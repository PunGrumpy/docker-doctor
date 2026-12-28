import { toTriggerInstruction } from "../parsers/onbuild-trigger";
import { shareFacts } from "../rules/env-scopes";
import { allDockerfileRules } from "../rules/index";
import { onbuildTriggerRules } from "../rules/security";
import type {
  Diagnostic,
  DockerfileBuild,
  DockerfileDirectives,
  DockerfileInstruction,
  DockerfileRule,
  RuleSeverity,
} from "../types/index";
import { isAnalyzableDockerfile } from "./analyzable";
import { resolveSeverity } from "./resolve-severity";

// Each `ONBUILD <INSTRUCTION> <args>` followed by its trigger.
const withOnbuildTriggers = (
  instructions: DockerfileInstruction[]
): DockerfileInstruction[] =>
  // Without one it is the same list, so the rules share its facts.
  instructions.some(({ instruction }) => instruction === "ONBUILD")
    ? instructions.flatMap((inst) => {
        const trigger = toTriggerInstruction(inst);

        return trigger === null ? [inst] : [inst, trigger];
      })
    : instructions;

export interface RuleSettings {
  categoriesConfig?: Record<string, RuleSeverity>;
  rulesConfig?: Record<string, RuleSeverity>;
}

/** One Dockerfile, and what a scan knows about it. */
interface DockerfileCheck {
  build?: DockerfileBuild;
  directives?: DockerfileDirectives;
  file: string;
  hidesLines?: boolean;
  instructions: DockerfileInstruction[];
  projectFiles?: string[];
}

export const checkDockerfile = (
  {
    build,
    directives,
    file,
    hidesLines,
    instructions,
    projectFiles,
  }: DockerfileCheck,
  { categoriesConfig, rulesConfig }: RuleSettings,
  rules: readonly DockerfileRule[] = allDockerfileRules
): Diagnostic[] => {
  // A file with no instructions (empty, comment-only, a stub) has nothing
  // to check. Whole-file rules such as no-root-user would otherwise report
  // the absence of a USER line as "runs as root".
  if (!isAnalyzableDockerfile(instructions)) {
    return [];
  }

  const diagnostics: Diagnostic[] = [];
  const withTriggers = withOnbuildTriggers(instructions);
  const context = shareFacts({ build, directives, hidesLines, projectFiles });

  for (const rule of rules) {
    const severity = resolveSeverity(rule, rulesConfig, categoriesConfig);

    if (severity === "off") {
      continue;
    }

    // A trigger runs in a child build, so only rules that judge an
    // instruction by its own text see it. Stage rules such as no-root-user
    // describe this image and would misread it.
    const ruleDiagnostics = rule.check(
      onbuildTriggerRules.has(rule) ? withTriggers : instructions,
      file,
      context
    );

    for (const diag of ruleDiagnostics) {
      diag.category = rule.category;

      if (severity !== rule.defaultSeverity) {
        diag.severity = severity;
      }
    }

    diagnostics.push(...ruleDiagnostics);
  }

  return diagnostics;
};

export const runDockerfileRules = (
  instructions: DockerfileInstruction[],
  file: string,
  projectFiles: string[],
  rulesConfig?: Record<string, RuleSeverity>,
  categoriesConfig?: Record<string, RuleSeverity>,
  directives?: DockerfileDirectives
): Diagnostic[] =>
  checkDockerfile(
    { directives, file, instructions, projectFiles },
    { categoriesConfig, rulesConfig }
  );
