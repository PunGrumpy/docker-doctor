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

const TRIGGER_RE = /^(?<inst>[A-Za-z]+)\s+(?<args>\S[\s\S]*)$/u;

// Each `ONBUILD <INSTRUCTION> <args>` followed by its trigger as an
// instruction of its own, on the same line. A heredoc trigger keeps its
// header so rules read the body as data, as they do for `ADD <<EOF`.
const withOnbuildTriggers = (
  instructions: DockerfileInstruction[]
): DockerfileInstruction[] =>
  instructions.flatMap((inst) => {
    const groups =
      inst.instruction === "ONBUILD"
        ? TRIGGER_RE.exec(inst.args.trim())?.groups
        : undefined;

    if (groups === undefined) {
      return [inst];
    }

    const trigger: DockerfileInstruction = {
      args: groups.args,
      instruction: groups.inst.toUpperCase(),
      line: inst.line,
      raw: inst.raw,
    };

    const heredocHeader =
      inst.heredocHeader === undefined
        ? undefined
        : TRIGGER_RE.exec(inst.heredocHeader.trim())?.groups?.args;

    if (heredocHeader !== undefined) {
      trigger.heredocHeader = heredocHeader;
      trigger.heredocStart = inst.heredocStart;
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
