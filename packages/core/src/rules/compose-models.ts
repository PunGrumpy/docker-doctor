import {
  composeField,
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import {
  mutableRefIssue,
  parseImageRef,
  resolvesToNoReference,
} from "../parsers/image-ref";
import type {
  ComposeMapping,
  ComposeRule,
  ComposeValue,
  Diagnostic,
} from "../types/index";
import { applyFoldsAndDefaults } from "./compose-mounts";
import { composeContainers, composeServices } from "./compose-services";
import type { ComposeUnit } from "./compose-services";
import { createDiagnostic } from "./create-diagnostic";
import { quoteResolved, quoteText, quoteUnder } from "./quote-text";

const MODEL_VARIABLE = /\$\{?[A-Za-z_]/u;

const isMissingModelName = (
  name: string,
  defined: ReadonlySet<string>
): boolean =>
  !defined.has(name) &&
  (defined.size === 0 || !MODEL_VARIABLE.test(name.replaceAll("$$", " ")));

/**
 * Narrows a compose document to its top-level `models:` entries
 * (Docker Model Runner, Compose ≥ 2.38).
 */
export const topLevelModels = (
  composeContent: ComposeValue
): ComposeMapping => {
  const models = composeField(composeContent, "models");

  return isComposeMapping(models) ? models : {};
};

export const hasIncludes = (project: ComposeValue): boolean => {
  const include = composeField(project, "include");

  return isComposeSequence(include) && include.length > 0;
};

export const undefinedModelReference: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    // With an override, a model the base declares can be referenced from
    // the override and the other way round.
    const project = context?.project ?? composeContent;

    // Included files are not read, and any of them may declare the model.
    if (hasIncludes(project)) {
      return [];
    }

    const diagnostics: Diagnostic[] = [];
    const defined = new Set(Object.keys(topLevelModels(project)));

    const flag = (
      { path, subject }: ComposeUnit,
      modelName: string,
      pathTail: string | number
    ) => {
      diagnostics.push(
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          `${subject} references model ${quoteText(modelName)}, which is not declared in the top-level models section. Compose cannot resolve it.`,
          this.help,
          context?.locate?.([...path, "models", pathTail]) ??
            context?.locate?.(path)
        )
      );
    };

    for (const unit of composeContainers(composeContent)) {
      const { models } = unit.config;

      if (isComposeSequence(models)) {
        for (const [index, entry] of models.entries()) {
          if (isComposeString(entry) && isMissingModelName(entry, defined)) {
            flag(unit, entry, index);
          }
        }
      } else if (isComposeMapping(models)) {
        for (const modelName of Object.keys(models)) {
          if (!defined.has(modelName)) {
            flag(unit, modelName, modelName);
          }
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "error",
  help: "Every name under a service's `models:` must match an entry in the top-level `models:` element. Declare the model there (with its `model:` OCI artifact) or fix the reference.",
  key: "docker-doctor/undefined-model-reference",
  message: "Service model references must be declared in top-level models",
};

interface ModelBinding {
  subject: string;
  model: string;
  /** The second part is the name that the model stands under. */
  path: [root: string, name: string, ...rest: (string | number)[]];
}

// The models a `provider: { type: model, options: { model } }` block names, each
// with the rest of its path. Compose takes one value or a list for an option.
const providerModels = (
  provider: ComposeValue | undefined
): { model: string; place: number[] }[] => {
  if (composeField(provider, "type") !== "model") {
    return [];
  }

  const option = composeField(composeField(provider, "options"), "model");

  if (isComposeString(option)) {
    return [{ model: option, place: [] }];
  }

  return isComposeSequence(option)
    ? option.flatMap((model, index) =>
        isComposeString(model) ? [{ model, place: [index] }] : []
      )
    : [];
};

// Top-level `models:` (Compose ≥ 2.38) plus the older service-level
// `provider: { type: model }` form (Compose ≥ 2.35).
const collectModelBindings = (composeContent: ComposeValue): ModelBinding[] => {
  const bindings: ModelBinding[] = [];

  for (const [name, config] of Object.entries(topLevelModels(composeContent))) {
    if (!isComposeMapping(config)) {
      continue;
    }

    const { model } = config;

    if (isComposeString(model)) {
      bindings.push({
        model,
        path: ["models", name, "model"],
        subject: `Model ${quoteText(name)} artifact`,
      });
    }
  }

  for (const [name, config] of composeServices(composeContent)) {
    for (const { model, place } of providerModels(config.provider)) {
      bindings.push({
        model,
        path: ["services", name, "provider", "options", "model", ...place],
        subject: `Service ${quoteText(name)} model provider`,
      });
    }
  }

  return bindings;
};

export const pinModelVersion: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    for (const { subject, model, path } of collectModelBindings(
      composeContent
    )) {
      const resolved = applyFoldsAndDefaults(model);
      const ref = parseImageRef(resolved);

      const issue =
        resolvesToNoReference(model, resolved) || ref.isVariable
          ? undefined
          : mutableRefIssue(ref);

      if (issue === undefined) {
        continue;
      }

      const problem =
        issue === "untagged"
          ? "does not specify a tag"
          : "uses the mutable 'latest' tag";

      const quote = (text: string): string =>
        quoteUnder(path[1], resolved, text, { takesBareName: true });

      const detail =
        resolved === model
          ? `${subject} ${quote(quoteText(model))} ${problem}.`
          : `${subject} ${quote(quoteText(model))} resolves to ${quote(quoteResolved(model, resolved))} by default, which ${problem}.`;

      diagnostics.push(
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          `${detail} Every pull may fetch different weights.`,
          this.help,
          context?.locate?.(path)
        )
      );
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Pin the model to a specific tag (e.g. `ai/gemma3:4B-Q4_0`) so every environment runs the same weights. Model behavior differences are far harder to debug than software version drift.",
  key: "docker-doctor/pin-model-version",
  message: "Pin models to a specific tag or digest",
};

export const composeModelRules = [undefinedModelReference, pinModelVersion];
