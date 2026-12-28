import type { DockerfileInstruction } from "../types/index";
import type { BuildStage } from "./build-stages";
import { collectStages } from "./build-stages";
import { parseExecForm } from "./exec-form";
import { toTriggerInstruction } from "./onbuild-trigger";
import { SHELL_NAME_RE } from "./run-commands";

// The images whose default shell is cmd. Docker publishes its own ones for Windows
// under `winamd64`, and `ltsc2022` is a release of Windows.
const WINDOWS_IMAGE_RE =
  /windows|nanoserver|servercore|winamd64|ltsc\d|dotnet\/framework/u;

const WINDOWS_PLATFORM_RE = /--platform=["']?windows/iu;

interface StageShell {
  /** Whether the SHELL in effect is another one than a POSIX shell. */
  hasOtherShell: boolean;
  /** Whether a RUN may meet cmd or PowerShell, whatever SHELL stands above it. */
  isWindows: boolean;
}

const isWindowsBase = ({ base, from }: BuildStage): boolean =>
  WINDOWS_IMAGE_RE.test(base) || WINDOWS_PLATFORM_RE.test(from.args);

const isOtherShell = (args: string): boolean =>
  !SHELL_NAME_RE.test(parseExecForm(args)?.[0] ?? "");

const setsOtherShell = (inst: DockerfileInstruction): boolean => {
  const trigger = toTriggerInstruction(inst);

  return trigger?.instruction === "SHELL" && isOtherShell(trigger.args);
};

/**
 * The RUNs in which a `#` starts a comment, as far as the file tells. In cmd it
 * starts none, and PowerShell has `<# … #>` as well. Any sign of another shell
 * leaves the RUN out, because the text behind a `#` may be a command there.
 */
export const findPosixRuns = (
  instructions: DockerfileInstruction[]
): ReadonlySet<DockerfileInstruction> => {
  const runs = new Set<DockerfileInstruction>();

  // Only a file for Windows needs another escape character than a backslash.
  if (instructions[0]?.escapeCharacter !== undefined) {
    return runs;
  }

  const byName = new Map<string, StageShell>();

  const visit = (
    own: DockerfileInstruction[],
    shell: StageShell
  ): StageShell => {
    let { hasOtherShell, isWindows } = shell;

    for (const inst of own) {
      if (inst.instruction === "SHELL") {
        hasOtherShell = isOtherShell(inst.args);
      } else if (inst.instruction === "RUN" && !hasOtherShell && !isWindows) {
        runs.add(inst);
      }

      isWindows ||= setsOtherShell(inst);
    }

    return { hasOtherShell, isWindows };
  };

  const stages = collectStages(instructions);

  // A fragment with no FROM.
  if (stages.length === 0) {
    visit(instructions, { hasOtherShell: false, isWindows: false });
  }

  for (const stage of stages) {
    const end = visit(
      stage.instructions,
      byName.get(stage.base) ?? {
        hasOtherShell: false,
        isWindows: isWindowsBase(stage),
      }
    );

    if (stage.name !== null) {
      const other = byName.get(stage.name);

      // A FROM may mean any stage above that has the name.
      byName.set(stage.name, {
        hasOtherShell: end.hasOtherShell || other?.hasOtherShell === true,
        isWindows: end.isWindows || other?.isWindows === true,
      });
    }
  }

  return runs;
};
