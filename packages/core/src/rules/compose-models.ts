import {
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
import { composeServices } from "./compose-services";
import { createDiagnostic } from "./create-diagnostic";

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
  if (!isComposeMapping(composeContent)) {
    return {};
  }

  const { models } = composeContent;

  return isComposeMapping(models) ? models : {};
};

// Files a top-level `include:` lists add their models to the project, and the
// scan does not load them, so any name may be declared there.
const includesOtherFiles = (project: ComposeValue): boolean => {
  if (!isComposeMapping(project)) {
    return false;
  }

  const { include } = project;

  return isComposeSequence(include) && include.length > 0;
};

export const undefinedModelReference: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    // With an override, a model the base declares can be referenced from
    // the override and the other way round.
    const project = context?.project ?? composeContent;

    if (includesOtherFiles(project)) {
      return diagnostics;
    }

    const defined = new Set(Object.keys(topLevelModels(project)));

    const flag = (
      serviceName: string,
      modelName: string,
      pathTail: string | number
    ) => {
      diagnostics.push(
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          `Service '${serviceName}' references model '${modelName}', which is not declared in the top-level models section. Compose cannot resolve it.`,
          this.help,
          context?.locate?.(["services", serviceName, "models", pathTail]) ??
            context?.locate?.(["services", serviceName])
        )
      );
    };

    for (const [name, config] of composeServices(composeContent)) {
      const { models } = config;

      if (isComposeSequence(models)) {
        for (const [index, entry] of models.entries()) {
          if (isComposeString(entry) && isMissingModelName(entry, defined)) {
            flag(name, entry, index);
          }
        }
      } else if (isComposeMapping(models)) {
        for (const modelName of Object.keys(models)) {
          if (!defined.has(modelName)) {
            flag(name, modelName, modelName);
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
  path: (string | number)[];
}

// The model a `provider: { type: model, options: { model } }` block names,
// or null when the block is missing or is another kind of provider.
const providerModel = (provider: ComposeValue | undefined): string | null => {
  if (!isComposeMapping(provider)) {
    return null;
  }

  const { type, options } = provider;

  if (type !== "model" || !isComposeMapping(options)) {
    return null;
  }

  const { model } = options;

  return isComposeString(model) ? model : null;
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
        subject: `Model '${name}' artifact`,
      });
    }
  }

  for (const [name, config] of composeServices(composeContent)) {
    const model = providerModel(config.provider);

    if (model !== null) {
      bindings.push({
        model,
        path: ["services", name, "provider", "options", "model"],
        subject: `Service '${name}' model provider`,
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

      const detail =
        resolved === model
          ? `${subject} '${model}' ${problem}.`
          : `${subject} '${model}' resolves to '${resolved}' by default, which ${problem}.`;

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
