import { ParseError } from "../errors";
import { withoutMarks } from "../rules/finding-identity";
import { quoteText } from "../rules/quote-text";
import type {
  ComposeText,
  ComposeValue,
  DockerfileDirectives,
  DockerfileInstruction,
} from "../types/index";
import { fillDefaults, frontendArgument } from "./compose-build";
import { countLines } from "./compose-text";
import {
  composeField,
  isComposeMapping,
  isComposeString,
} from "./compose-value";
import {
  DEFAULT_ESCAPE,
  DOCKERFILE_FRONTENDS,
  parseDockerfileDirectives,
  parseFrontendImage,
} from "./dockerfile-directives";
import { parseDockerfile, usesDockerfileSyntax } from "./dockerfile-parser";

export interface InlineDockerfile {
  directives: DockerfileDirectives;
  instructions: DockerfileInstruction[];
  /** The text that Compose builds, with its own variables filled in. */
  text: string;
}

// A line that starts with a value nobody knows can be any instruction or none.
const hideUnknownLines = (text: string, unknownStart: string): string =>
  text
    .split("\n")
    .map((line) =>
      line.trimStart().startsWith(unknownStart) ? `#${line}` : line
    )
    .join("\n");

const TEXT_LINE_RE = /^[ \t]*[^\s#]/mu;

// `parseDockerfile` takes a file with no known instruction for something else
// than a Dockerfile. The text under this key can be nothing else.
const parseText = (text: string): DockerfileInstruction[] => {
  const instructions = parseDockerfile(text);

  if (
    instructions.length === 0 &&
    TEXT_LINE_RE.test(text) &&
    usesDockerfileSyntax(text)
  ) {
    throw new ParseError({
      file: "Dockerfile",
      message:
        "No line starts with a Dockerfile keyword. BuildKit rejects this Dockerfile too.",
    });
  }

  return instructions;
};

/**
 * Reads the text of `dockerfile_inline`. A variable that only the environment
 * sets becomes an escaped `\${NAME}`. To BuildKit that is text with a dollar
 * sign in it, so no `ARG` or `ENV` of the same name gives it a value.
 */
export const readInlineDockerfile = (written: string): InlineDockerfile => {
  const directive = parseDockerfileDirectives(written).escape;
  const unknownStart = `${directive ?? DEFAULT_ESCAPE}\${`;
  let text = fillDefaults(written, (name) => `${unknownStart}${name}}`);
  let instructions: DockerfileInstruction[];

  try {
    instructions = parseText(text);
  } catch (error: unknown) {
    const known = hideUnknownLines(text, unknownStart);

    if (known === text) {
      throw error;
    }

    text = known;
    instructions = parseText(text);
  }

  const { syntax, ...directives } = parseDockerfileDirectives(text);

  return {
    directives:
      syntax === undefined || syntax.value.includes("$")
        ? directives
        : { ...directives, syntax },
    instructions,
    text,
  };
};

/** The same, or null for a text that BuildKit refuses. */
export const readInlineOrNull = (text: string): InlineDockerfile | null => {
  try {
    return readInlineDockerfile(text);
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return null;
    }

    throw error;
  }
};

/**
 * What to add to a line of the text for its line in the Compose file. Undefined
 * when only the line of the key is known.
 */
export const inlineLineShift = (
  text: string,
  { line, literalLines }: ComposeText
): number | undefined =>
  countLines(text) === literalLines ? line - 1 : undefined;

/** The text that a container builds from, unless it is empty. */
export const inlineTextOf = (
  container: ComposeValue | undefined
): string | undefined => {
  const text = composeField(
    composeField(container, "build"),
    "dockerfile_inline"
  );

  return isComposeString(text) && text.trim() !== "" ? text : undefined;
};

// Another frontend may read a text that the one of Docker refuses.
const selectsOtherFrontend = (container: ComposeValue | undefined): boolean => {
  const frontend = frontendArgument(composeField(container, "build"));

  return (
    frontend !== undefined &&
    (frontend === null ||
      !DOCKERFILE_FRONTENDS.has(parseFrontendImage(frontend).name))
  );
};

/**
 * Throws for the first text that BuildKit refuses, as the build of its service
 * fails and no rule can read it.
 */
export const refuseBrokenDockerfiles = (
  document: ComposeValue,
  file: string
): void => {
  const read = new Set<string>();

  for (const root of ["services", "jobs"]) {
    const containers = composeField(document, root);

    for (const [name, config] of isComposeMapping(containers)
      ? Object.entries(containers)
      : []) {
      const text = inlineTextOf(config);

      if (
        text === undefined ||
        read.has(text) ||
        selectsOtherFrontend(config)
      ) {
        continue;
      }

      read.add(text);

      try {
        readInlineDockerfile(text);
      } catch (error: unknown) {
        throw error instanceof ParseError
          ? new ParseError({
              file,
              message: `The dockerfile_inline of ${withoutMarks(quoteText(name))} cannot be read, counting its lines from 1. ${error.message}`,
            })
          : error;
      }
    }
  }
};
