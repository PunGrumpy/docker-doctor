import type { DockerfileInstruction } from "../types/index";
import { splitAtSeparators } from "./printed-commands";
import { readHeredocTexts, readInnerScript, runExecForm } from "./run-commands";
import { stripRunFlags } from "./run-flags";
import { readShellScript } from "./shell-script";

/** The text of one command of a RUN, with the quotes that it is written in. */
export interface CommandText {
  /** Whether a comment stood in it, which is cut out. */
  hasComment: boolean;
  /**
   * Whether it stands in a text that no shell is known to run, such as a file that
   * `cat` writes.
   */
  isData: boolean;
  text: string;
}

const CONTINUATION_RE = /\\\r?\n/gu;

const withoutComments = (script: string): string => {
  if (!script.includes("#")) {
    return script;
  }

  let kept = "";
  let at = 0;

  for (const { end, start } of readShellScript(script).comments) {
    kept += script.slice(at, start);
    at = end;
  }

  return kept + script.slice(at);
};

const splitCommands = (script: string): string[] =>
  splitAtSeparators(script.replaceAll(CONTINUATION_RE, ""));

const STARTS_SHELL_RE = /(?:sh|su)\s/u;

interface ShellCall {
  script: string;
  /** The words around the script, such as a variable that it reads. */
  words: string[];
}

// The script that a text gives to a shell. A text that runs a second command, as
// the one in a `$( )`, is left as it is.
const readShellCall = (text: string): ShellCall | undefined => {
  if (!STARTS_SHELL_RE.test(text)) {
    return undefined;
  }

  const [event, ...rest] = readShellScript(text).events.filter(
    ({ kind }) => kind === "command" || kind === "open"
  );

  if (event?.kind !== "command" || rest.length > 0) {
    return undefined;
  }

  const script = readInnerScript(event.words);

  return script === undefined
    ? undefined
    : { script, words: event.words.filter((word) => word !== script) };
};

const plainText = (text: string): CommandText => ({
  hasComment: false,
  isData: false,
  text,
});

// The commands of a text that need not be a shell script, such as a file that `cat`
// writes. A quote in it may end nowhere, so each line is read on its own.
const readLines = (text: string): CommandText[] => {
  const texts: CommandText[] = [];

  for (const line of text.replaceAll(CONTINUATION_RE, "").split("\n")) {
    for (const command of splitAtSeparators(line)) {
      texts.push({ hasComment: false, isData: true, text: command });
    }
  }

  return texts;
};

// The commands of a script that a POSIX shell reads. A `sh -c "…"` in it is read
// as the commands that it runs.
const readScript = (first: string): CommandText[] => {
  const scripts = [first];
  const texts: CommandText[] = [];

  for (const script of scripts) {
    const uncommented = withoutComments(script);

    const written =
      uncommented === script ? undefined : new Set(splitCommands(script));

    for (const text of splitCommands(uncommented)) {
      const call = readShellCall(text);

      if (call === undefined) {
        const hasComment = written?.has(text) === false;
        texts.push({ hasComment, isData: false, text });
      } else {
        scripts.push(call.script);
        texts.push(plainText(call.words.join(" ")));
      }
    }
  }

  return texts;
};

/**
 * The commands of a RUN as they are written, for a rule that looks for a command
 * anywhere in a text, such as one that `eval` runs.
 */
export const readCommandTexts = (
  inst: DockerfileInstruction,
  posixRuns: ReadonlySet<DockerfileInstruction>
): CommandText[] => {
  const argv = runExecForm(inst);

  if (argv !== null) {
    const script = readInnerScript(argv);
    const words = argv.filter((word) => word !== script);

    return [
      ...splitAtSeparators(words.join(" ")).map(plainText),
      ...(script === undefined ? [] : readScript(script)),
    ];
  }

  const isPosix = posixRuns.has(inst);

  if (inst.heredocHeader === undefined) {
    const args = stripRunFlags(inst.args);

    return isPosix ? readScript(args) : splitAtSeparators(args).map(plainText);
  }

  const { data, scripts } = readHeredocTexts(inst);

  return [
    ...scripts.flatMap(isPosix ? readScript : readLines),
    ...data.flatMap(readLines),
  ];
};
