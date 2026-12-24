import { readOnbuildTrigger } from "../parsers/onbuild-trigger";
import { allDockerfileRules } from "../rules/index";
import { onbuildTriggerRules } from "../rules/security";
import type {
  DockerfileDirectives,
  DockerfileInstruction,
  Diagnostic,
  RuleSeverity,
} from "../types/index";
import { isAnalyzableDockerfile } from "./analyzable";
import { resolveSeverity } from "./resolve-severity";

// Each `ONBUILD <INSTRUCTION> <args>` followed by its trigger as an
// instruction of its own, on the same line. A heredoc trigger keeps its
// header so rules read the body as data, as they do for `ADD <<EOF`.
const withOnbuildTriggers = (
  instructions: DockerfileInstruction[]
): DockerfileInstruction[] =>
  instructions.flatMap((inst) => {
    const read =
      inst.instruction === "ONBUILD"
        ? readOnbuildTrigger(inst.args.trimEnd())
        : null;

    if (read === null) {
      return [inst];
    }

    const trigger: DockerfileInstruction = {
      args: read.args,
      instruction: read.instruction,
      line: inst.line,
      raw: inst.raw,
    };

    const heredocHeader =
      inst.heredocHeader === undefined
        ? undefined
        : readOnbuildTrigger(inst.heredocHeader.trimEnd())?.args;

    if (heredocHeader !== undefined) {
      trigger.heredocHeader = heredocHeader;
    }

    return [inst, trigger];
  });

export const runDockerfileRules = (
  instructions: DockerfileInstruction[],
  file: string,
  projectFiles: string[],
  rulesConfig?: Record<string, RuleSeverity>,
  categoriesConfig?: Record<string, RuleSeverity>,
  directives?: DockerfileDirectives
): Diagnostic[] => {
  // A file with no instructions (empty, comment-only, a stub) has nothing
  // to check. Whole-file rules such as no-root-user would otherwise report
  // the absence of a USER line as "runs as root".
  if (!isAnalyzableDockerfile(instructions)) {
    return [];
  }

  const diagnostics: Diagnostic[] = [];
  const withTriggers = withOnbuildTriggers(instructions);

  for (const rule of allDockerfileRules) {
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
      {
        directives,
        projectFiles,
      }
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
