import type { Node, Pair } from "yaml";
import { isAlias, isPair, isScalar, isSeq, Scalar } from "yaml";

import { parseComposeYaml } from "../parsers/go-yaml";
import { readComposeText } from "../parsers/variable-value";
import type { AliasTargets } from "../parsers/yaml-to-js";
import { findAliasTargets, nodesOf, resolveNode } from "../parsers/yaml-to-js";
import type { Span } from "./redact-secrets";
import {
  findArgumentSecrets,
  findDockerfileSecrets,
  findFileSecrets,
  findTextSecrets,
  hideSpans,
  inOrder,
  looksSecret,
  maskLines,
} from "./redact-secrets";
import { hasLiteralText, isMaskedSecretValue } from "./secret-keywords";
import { findSecretsInValue } from "./variable-secrets";

const LINE_TEXT_RE = /\S(?:[^\n]*\S)?/gu;

// One span for each line, so a mask keeps the indentation of the lines.
const eachLine = (text: string, { end, start }: Span): Span[] =>
  [...text.slice(start, end).matchAll(LINE_TEXT_RE)].map(
    ({ 0: line, index }) => ({
      end: start + index + line.length,
      start: start + index,
    })
  );

// Where the value of a scalar is written, without its quotes or the line
// that opens its block.
const contentOf = (text: string, { range, type }: Scalar): Span => {
  const [start, end] = range ?? [0, 0];

  if (type === Scalar.QUOTE_DOUBLE || type === Scalar.QUOTE_SINGLE) {
    return { end: end - 1, start: start + 1 };
  }

  return type === Scalar.BLOCK_FOLDED || type === Scalar.BLOCK_LITERAL
    ? { end, start: text.indexOf("\n", start) + 1 }
    : { end, start };
};

const CHARACTER_RE = /\S/gu;
const SINGLE_QUOTED_CHARACTER_RE = /''|\S/gu;

const DOUBLE_QUOTED_CHARACTER_RE =
  /\\(?:x[\dA-Fa-f]{2}|u[\dA-Fa-f]{4}|U[\dA-Fa-f]{8}|.)|\S/gsu;

const characterPattern = ({ type }: Scalar): RegExp => {
  if (type === Scalar.QUOTE_DOUBLE) {
    return DOUBLE_QUOTED_CHARACTER_RE;
  }

  return type === Scalar.QUOTE_SINGLE
    ? SINGLE_QUOTED_CHARACTER_RE
    : CHARACTER_RE;
};

// What follows the backslash of an escape, or the first of two single quotes.
const ESCAPE_RE = /^(?:\\|'(?='))(?<name>.+)$/su;
const CODE_RE = /^[xuU](?<code>[\dA-Fa-f]{2,8})$/u;
const LAST_CODE_POINT = 0x10_ff_ff;

// The escapes of YAML that do not stand for the character after the backslash.
const NAMED_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["0", "\0"],
  ["a", "\u0007"],
  ["b", "\b"],
  ["e", "\u001B"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["N", "\u0085"],
  ["_", "\u00A0"],
  ["L", "\u2028"],
  ["P", "\u2029"],
]);

const decodeCharacter = (spelling: string): string => {
  const name = ESCAPE_RE.exec(spelling)?.groups?.name;

  if (name === undefined) {
    return spelling;
  }

  const code = CODE_RE.exec(name)?.groups?.code;

  if (code === undefined) {
    return NAMED_ESCAPES.get(name) ?? name;
  }

  const codePoint = Number.parseInt(code, 16);

  return codePoint > LAST_CODE_POINT
    ? spelling
    : String.fromCodePoint(codePoint);
};

const BLANK_RE = /^\s$/u;

// The place in `content` of each character of a value, or undefined when they
// do not match one to one, as for a character spelled with two escapes. YAML
// folds the blanks of a value, so a blank has no place.
const placeCharacters = (
  content: string,
  value: string,
  pattern: RegExp
): (Span | undefined)[] | undefined => {
  const written = [...content.matchAll(pattern)].flatMap(
    ({ 0: spelling, index }) => {
      const character = decodeCharacter(spelling);
      const place = { end: index + spelling.length, start: index };

      return BLANK_RE.test(character) ? [] : [{ character, place }];
    }
  );

  const characters = [...value.matchAll(CHARACTER_RE)];
  const places = Array.from<Span | undefined>({ length: value.length });

  for (const [position, { 0: character, index }] of characters.entries()) {
    const match = written.at(position);

    if (match?.character !== character) {
      return undefined;
    }

    places[index] = match.place;
  }

  return written.length === characters.length ? places : undefined;
};

const placeSecrets = (
  text: string,
  scalar: Scalar,
  secrets: readonly Span[]
): Span[] => {
  if (secrets.length === 0) {
    return [];
  }

  const content = contentOf(text, scalar);

  const places = placeCharacters(
    text.slice(content.start, content.end),
    scalar.source ?? "",
    characterPattern(scalar)
  );

  if (places === undefined) {
    return eachLine(text, content);
  }

  return inOrder(secrets).flatMap(({ end, start }) => {
    const inside = places
      .slice(start, end)
      .filter((place) => place !== undefined);

    return eachLine(text, {
      end: content.start + (inside.at(-1)?.end ?? 0),
      start: content.start + (inside.at(0)?.start ?? 0),
    });
  });
};

const scalarAt = (
  node: Pair["key"],
  targets: AliasTargets
): Scalar | undefined => {
  const target = resolveNode(node, targets);

  return isScalar(target) ? target : undefined;
};

interface FoundSecrets {
  scalar: Scalar;
  // Their places in the value of the scalar.
  spans: readonly Span[];
}

const wholeValue = (scalar: Scalar): FoundSecrets => ({
  scalar,
  spans: [{ end: scalar.source?.length ?? 0, start: 0 }],
});

// The secrets rule reads the value with the variables of the `.env` file in it. The
// frame prints it as it is written, so any literal beside a variable counts.
const isSecretText = (text: string): boolean =>
  isMaskedSecretValue(text) || hasLiteralText(readComposeText(text).text);

// The values under a secret key. Each name and each value is judged once, so
// a long one with many aliases is not read again for each.
const findSecretValues = (
  nodes: readonly (Node | Pair)[],
  targets: AliasTargets
): FoundSecrets[] => {
  const judged = new Map<string, boolean>();
  const values = new Set<Scalar>();

  for (const node of nodes) {
    if (isPair(node)) {
      const name = scalarAt(node.key, targets)?.source ?? "";
      const isSecret = judged.get(name) ?? looksSecret(name);
      const value = scalarAt(node.value, targets);

      judged.set(name, isSecret);

      if (isSecret && value !== undefined) {
        values.add(value);
      }
    }
  }

  return [...values].flatMap((value) =>
    isSecretText(value.source ?? "") ? [wholeValue(value)] : []
  );
};

// An alias repeats the text of the value it names. Past this many characters
// in a file, a list with an alias is masked whole and not read.
const MAX_REPEATED_CHARACTERS = 1_000_000;

// The secrets in each list, read as the arguments of a command.
const findSecretArguments = (
  nodes: readonly (Node | Pair)[],
  targets: AliasTargets
): FoundSecrets[] => {
  let repeated = 0;

  return nodes.flatMap((node) => {
    if (!isSeq(node)) {
      return [];
    }

    const aliases = node.items.filter((item) => isAlias(item));

    for (const alias of aliases) {
      repeated += scalarAt(alias, targets)?.source?.length ?? 0;
    }

    const scalars = node.items.map((item) => scalarAt(item, targets));

    if (aliases.length > 0 && repeated > MAX_REPEATED_CHARACTERS) {
      return scalars.flatMap((scalar) =>
        scalar === undefined ? [] : [wholeValue(scalar)]
      );
    }

    const spans = findArgumentSecrets(
      scalars.map((scalar) => scalar?.source ?? "")
    );

    return scalars.flatMap((scalar, index) =>
      scalar === undefined ? [] : [{ scalar, spans: spans[index] }]
    );
  });
};

// The lists of variables that the secrets rule reads.
const ENTRY_LISTS: ReadonlySet<string> = new Set(["environment", "args"]);
const INLINE_DOCKERFILE: ReadonlySet<string> = new Set(["dockerfile_inline"]);

// The values under one of these keys, each of them once.
const valuesUnder = (
  keys: ReadonlySet<string>,
  nodes: readonly (Node | Pair)[],
  targets: AliasTargets
): Set<Node> =>
  new Set(
    nodes.flatMap((node) => {
      const isFound =
        isPair(node) && keys.has(scalarAt(node.key, targets)?.source ?? "");

      const value = isFound ? resolveNode(node.value, targets) : undefined;

      return value === undefined ? [] : [value];
    })
  );

// The secrets rule splits an entry such as `API_TOKEN=<value>` at its first `=`
// and judges the whole rest, with its blanks and commas.
const findEntrySecrets = (entry: string): Span[] => {
  const start = entry.indexOf("=") + 1;

  if (start === 0) {
    return [];
  }

  const key = entry.slice(0, start - 1);
  const value = entry.slice(start);

  return looksSecret(key) && isSecretText(value)
    ? [{ end: entry.length, start }]
    : findSecretsInValue(key, readComposeText(value)).map((place) => ({
        end: start + place.end,
        start: start + place.start,
      }));
};

const findSecretEntries = (
  nodes: readonly (Node | Pair)[],
  targets: AliasTargets
): FoundSecrets[] => {
  const entries = new Set(
    [...valuesUnder(ENTRY_LISTS, nodes, targets)].flatMap((list) =>
      isSeq(list) ? list.items.map((item) => scalarAt(item, targets)) : []
    )
  );

  return [...entries].flatMap((scalar) =>
    scalar === undefined
      ? []
      : [{ scalar, spans: findEntrySecrets(scalar.source ?? "") }]
  );
};

// What the secrets rule finds in a value whatever its key is, and what else looks like
// a secret in a text.
const findSecretTexts = (nodes: readonly (Node | Pair)[]): FoundSecrets[] =>
  nodes.flatMap((node) => {
    if (!isScalar(node)) {
      return [];
    }

    const { source = "" } = node;

    return [
      {
        scalar: node,
        spans: [
          ...findTextSecrets(source),
          ...findSecretsInValue("", readComposeText(source)),
        ],
      },
    ];
  });

const ESCAPED_DOLLAR = "$$";

// Compose hands the text to BuildKit with `$` for each `$$`, so `$$PG` is a variable
// there. The places are those in the text as the file writes it.
const findInlineSecrets = (source: string): Span[] => {
  const parts = source.split(ESCAPED_DOLLAR);
  const places: number[] = [];
  let start = 0;

  for (const part of parts) {
    // Behind the part stands the `$` of the next pair, or the end of the text.
    for (let at = start; at <= start + part.length; at += 1) {
      places.push(at);
    }

    start += part.length + ESCAPED_DOLLAR.length;
  }

  return findDockerfileSecrets(parts.join("$").split("\n")).map((place) => ({
    end: places[place.end],
    start: places[place.start],
  }));
};

// A service can hold its whole Dockerfile as one text.
const findInlineDockerfileSecrets = (
  nodes: readonly (Node | Pair)[],
  targets: AliasTargets
): FoundSecrets[] =>
  [...valuesUnder(INLINE_DOCKERFILE, nodes, targets)].flatMap((file) =>
    isScalar(file)
      ? [
          {
            scalar: file,
            spans: findInlineSecrets(file.source ?? ""),
          },
        ]
      : []
  );

const findYamlSecrets = (content: string): Span[] => {
  const { documents, text } = parseComposeYaml(content);
  // The text has no byte order mark, so its offsets fall behind the file's.
  const shift = content.length - text.length;
  const nodes = documents.flatMap((doc) => [...nodesOf(doc)]);

  const targets = new Map(
    documents.flatMap((doc) => [...findAliasTargets(doc)])
  );

  const secrets = new Map<Scalar, Span[]>();

  for (const { scalar, spans } of [
    ...findSecretValues(nodes, targets),
    ...findSecretArguments(nodes, targets),
    ...findSecretEntries(nodes, targets),
    ...findSecretTexts(nodes),
    ...findInlineDockerfileSecrets(nodes, targets),
  ]) {
    const known = secrets.get(scalar) ?? [];

    secrets.set(scalar, known);

    for (const span of spans) {
      known.push(span);
    }
  }

  return [...secrets].flatMap(([scalar, spans]) =>
    placeSecrets(text, scalar, spans).map(({ end, start }) => ({
      end: end + shift,
      start: start + shift,
    }))
  );
};

/**
 * Masks the lines of a Compose file. YAML can write one value in many ways,
 * so each key, value and list item is read as YAML reads it. The rest is read
 * like the lines of any file, for the comments between them.
 */
export const redactComposeLines = (lines: readonly string[]): string[] => {
  const text = lines.join("\n");

  const secrets = findYamlSecrets(text);
  const rest = hideSpans(text, secrets).split("\n");

  return maskLines(lines, [...secrets, ...findFileSecrets(rest)]);
};
