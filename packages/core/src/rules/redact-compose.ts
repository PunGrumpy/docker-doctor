import type { Node, Pair } from "yaml";
import { isAlias, isMap, isPair, isScalar, isSeq, Scalar } from "yaml";

import { stripLeadingBom } from "../parsers/dockerfile-directives";
import { parseComposeYaml } from "../parsers/go-yaml";
import { readComposeText } from "../parsers/variable-value";
import type { AliasTargets } from "../parsers/yaml-to-js";
import { findAliasTargets, nodesOf, resolveNode } from "../parsers/yaml-to-js";
import { isComment, readTokens } from "../parsers/yaml-tokens";
import type { Span } from "./redact-secrets";
import {
  findArgumentSecrets,
  findCommentSecrets,
  findDockerfileSecrets,
  findFileSecrets,
  findNamedValues,
  findOpenKeySecrets,
  findRepeatedSecrets,
  findSpacedSecrets,
  findTextSecrets,
  findWords,
  hideSpans,
  inOrder,
  looksSecret,
  maskLines,
  moveSpans,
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
  scalar: Scalar | Span,
  secrets: readonly Span[]
): Span[] => {
  if (secrets.length === 0) {
    return [];
  }

  if (!isScalar(scalar)) {
    return secrets.flatMap(({ end, start }) =>
      eachLine(text, { end: scalar.start + end, start: scalar.start + start })
    );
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
  // A scalar, or the place of a text that YAML does not read as one.
  scalar: Scalar | Span;
  // Their places in the value of the scalar or in that text.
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

type JudgeName = (name: string) => boolean;

// Judges each name once, so a long one with many aliases is not read again for each.
const createNameJudge = (): JudgeName => {
  const judged = new Map<string, boolean>();

  return (name) => {
    const isSecret = judged.get(name) ?? looksSecret(name);

    judged.set(name, isSecret);

    return isSecret;
  };
};

// The values under a secret key, each of them once.
const findSecretValues = (
  nodes: readonly (Node | Pair)[],
  targets: AliasTargets,
  isSecretName: JudgeName
): FoundSecrets[] => {
  const values = new Set<Scalar>();

  for (const node of nodes) {
    if (isPair(node)) {
      const name = scalarAt(node.key, targets)?.source ?? "";
      const value = scalarAt(node.value, targets);

      if (isSecretName(name) && value !== undefined) {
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

const placeOf = (node: Node): Span => {
  const [start, end] = node.range ?? [0, 0];

  return { end, start };
};

// A colon at the end of an item or in front of a blank makes a mapping of it. This is
// where such a text stands, as in `- me:<value>:`.
const splitItemAt = (item: Pair["key"]): Span | undefined => {
  if (!isMap(item) || item.items.length !== 1) {
    return undefined;
  }

  const [{ key, value }] = item.items;
  const isText = isScalar(key) && (value === null || isScalar(value));

  return isText ? placeOf(item) : undefined;
};

// The secrets in each list, read as the arguments of a command.
const findSecretArguments = (
  text: string,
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

    const scalars = node.items.map(
      (item) => scalarAt(item, targets) ?? splitItemAt(item)
    );

    if (aliases.length > 0 && repeated > MAX_REPEATED_CHARACTERS) {
      return scalars.flatMap((scalar) =>
        isScalar(scalar) ? [wholeValue(scalar)] : []
      );
    }

    const spans = findArgumentSecrets(
      scalars.map((scalar) => {
        if (scalar === undefined) {
          return "";
        }

        return isScalar(scalar)
          ? (scalar.source ?? "")
          : text.slice(scalar.start, scalar.end);
      })
    );

    return scalars.flatMap((scalar, index) =>
      scalar === undefined ? [] : [{ scalar, spans: spans[index] }]
    );
  });
};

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

// The value of a variable. No blank ends a password in it.
const findVariableSecrets = (key: string, value: string): Span[] =>
  findSpacedSecrets(value, findSecretsInValue(key, readComposeText(value)));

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
    : findVariableSecrets(key, value).map((place) => ({
        end: start + place.end,
        start: start + place.start,
      }));
};

// The blocks whose items are settings.
const SETTING_BLOCK_RE = /^(?:annotations|args|environment|labels)$/iu;

interface SettingNode {
  // Whether it stands below a secret key.
  isSecret: boolean;
  node: Pair["key"];
}

// What stands in a list or a mapping of settings.
const settingsIn = (
  { isSecret, node }: SettingNode,
  targets: AliasTargets,
  isSecretName: JudgeName
): SettingNode[] => {
  if (isSeq(node)) {
    return node.items.map((item) => ({ isSecret, node: item }));
  }

  return isMap(node)
    ? node.items.flatMap(({ key, value }) => {
        const [name] = (scalarAt(key, targets)?.source ?? "").split("=", 1);
        const isBelow = isSecret || isSecretName(name);

        return [
          { isSecret, node: key },
          { isSecret: isBelow, node: value },
        ];
      })
    : [];
};

const readSetting = (scalar: Scalar, isSecret: boolean): FoundSecrets => {
  const { source = "" } = scalar;

  return isSecret && isSecretText(source)
    ? wholeValue(scalar)
    : {
        scalar,
        spans: [
          ...findEntrySecrets(source),
          ...findVariableSecrets("", source),
        ],
      };
};

// Each text in a block of settings. A person can write `KEY=value` in a list, as a key
// without a value, or in a list of lists, and any text below a secret key is a part of
// that secret.
const findSettingSecrets = (
  nodes: readonly (Node | Pair)[],
  targets: AliasTargets,
  isSecretName: JudgeName
): FoundSecrets[] => {
  const found: FoundSecrets[] = [];
  const read = { plain: new Set<Node>(), secret: new Set<Node>() };

  const pending = nodes.flatMap((node): SettingNode[] => {
    const name = isPair(node) ? scalarAt(node.key, targets)?.source : "";

    return isPair(node) && SETTING_BLOCK_RE.test(name ?? "")
      ? [{ isSecret: false, node: node.value }]
      : [];
  });

  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { isSecret } = next;
    const node = resolveNode(next.node, targets);
    const seen = isSecret ? read.secret : read.plain;

    if (node !== undefined && !seen.has(node)) {
      seen.add(node);

      if (isScalar(node)) {
        found.push(readSetting(node, isSecret));
      }

      for (const setting of settingsIn(
        { isSecret, node },
        targets,
        isSecretName
      )) {
        pending.push(setting);
      }
    }
  }

  return found;
};

// The keys that hold the text of a secret whose name stands above them.
const CONTENT_KEYS: ReadonlySet<string> = new Set([
  "content",
  "data",
  "default",
  "value",
]);

const SECRETS: ReadonlySet<string> = new Set(["secrets"]);
const SECRET_KEYS: ReadonlySet<string> = new Set(["content", "environment"]);

const VARIABLE_NAME_RE = /^[A-Z_][A-Z\d_]*$/u;

const isPrintedValue = (key: string, value: string): boolean =>
  key === "environment" ? VARIABLE_NAME_RE.test(value) : !isSecretText(value);

// The text of a secret one level below its name: the items of a list, and what
// `secrets:` gives as `content`.
const findNestedValues = (
  nodes: readonly (Node | Pair)[],
  targets: AliasTargets,
  isSecretName: JudgeName
): FoundSecrets[] => {
  const found: FoundSecrets[] = [];
  const read = new Set<Node>();

  const readValues = (node: Node | undefined, keys: ReadonlySet<string>) => {
    if (node === undefined || read.has(node)) {
      return;
    }

    read.add(node);

    const items = isSeq(node)
      ? node.items.map((item) => ({ key: "", value: item }))
      : [];

    const values = isMap(node)
      ? node.items.map(({ key, value }) => ({
          key: scalarAt(key, targets)?.source ?? "",
          value,
        }))
      : [];

    for (const { key, value } of [
      ...items,
      ...values.filter((pair) => keys.has(pair.key)),
    ]) {
      const scalar = scalarAt(value, targets);

      if (scalar !== undefined && !isPrintedValue(key, scalar.source ?? "")) {
        found.push(wholeValue(scalar));
      }
    }
  };

  for (const secrets of valuesUnder(SECRETS, nodes, targets)) {
    for (const { value } of isMap(secrets) ? secrets.items : []) {
      readValues(resolveNode(value, targets), SECRET_KEYS);
    }
  }

  for (const node of nodes) {
    const name = isPair(node)
      ? (scalarAt(node.key, targets)?.source ?? "")
      : "";

    if (isPair(node) && isSecretName(name)) {
      readValues(resolveNode(node.value, targets), CONTENT_KEYS);
    }
  }

  return found;
};

// `- DSN=Pwd=<value>:` and `- API_TOKEN=two: words` are a mapping to YAML, cut at a
// colon that its author took for text. No rule tells where that text ends, so all of
// it behind the first `=` is hidden.
const findSplitEntries = (
  text: string,
  nodes: readonly (Node | Pair)[]
): FoundSecrets[] =>
  nodes.flatMap((node): FoundSecrets[] => {
    if (!(isPair(node) && isScalar(node.key))) {
      return [];
    }

    const { source = "" } = node.key;

    if (!source.includes("=")) {
      return [{ scalar: node.key, spans: findNamedValues(source) }];
    }

    const { key, value } = node;
    const content = contentOf(text, key);
    const written = text.slice(content.start, content.end);

    // An escape can stand for the `=`.
    const name = written.includes("\\") ? 0 : written.indexOf("=") + 1;

    const end = isScalar(value) || isAlias(value) ? placeOf(value).end : 0;
    const start = content.start + name;
    const place = { end: Math.max(end, content.end), start };

    return [{ scalar: place, spans: [{ end: place.end - start, start: 0 }] }];
  });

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
          ...(source.includes("\n")
            ? findOpenKeySecrets(source.split("\n"))
            : []),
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

  const isSecretName = createNameJudge();
  const secrets = new Map<Scalar | Span, Span[]>();

  for (const { scalar, spans } of [
    ...findSecretValues(nodes, targets, isSecretName),
    ...findSecretArguments(text, nodes, targets),
    ...findSettingSecrets(nodes, targets, isSecretName),
    ...findNestedValues(nodes, targets, isSecretName),
    ...findSplitEntries(text, nodes),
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

const WORD_BREAK_RE = /[\s,;{}[\]"'=:]+/u;
const LONG_WORD_RE = /\S{6,}/gu;

const MAX_WORD_LENGTH = 15;

// A word of a sentence is short and has no digit.
const looksRandom = (word: string): boolean =>
  word.length > MAX_WORD_LENGTH || (/\d/u.test(word) && /[a-z]/iu.test(word));

// Beside a secret key, a comment can hold the value of last week, as in
// `API_TOKEN: ${API_TOKEN} # was <value>`.
const findValuesBeside = (text: string, { end, start }: Span): Span[] => {
  const line = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);

  return line.split(WORD_BREAK_RE).some(looksSecret)
    ? moveSpans(
        findWords(text.slice(start, end), LONG_WORD_RE, looksRandom),
        start
      )
    : [];
};

const QUOTE_RE = /["']/u;

// To YAML, ` #` ends a value that opens a quote after its start, as in
// `- A='Authorization: Bearer two #<value>'`. The string goes on to its other quote.
const findStringRest = (
  text: string,
  { end, start }: Span,
  valuesByEnd: ReadonlyMap<number, Span>
): Span[] => {
  const line = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
  const blanks = line.length - line.trimEnd().length;
  const secret = valuesByEnd.get(start - blanks);

  const value =
    secret === undefined ? "" : text.slice(secret.start, secret.end);

  const quote = QUOTE_RE.exec(value)?.[0];

  if (quote === undefined || value.split(quote).length % 2 === 1) {
    return [];
  }

  const rest = text.slice(start, end).indexOf(quote);

  return [{ end: rest === -1 ? end : start + rest, start }];
};

const COMMENT_START_RE = /^#+/u;
const COMMENT_BLOCK = "environment:\n  ";

// A part of each name that counts as one of a secret, a sign of a URL, a flag, an escape
// that can hide them, and a long word. A file can have thousands of comments, and to read
// one as YAML takes far longer than to look for these.
const SECRET_HINT_RE =
  /auth|cookie|cred|key|pass|pat|psw|pw|secret|token|[?@\\]|-[pu]|[a-z\d]{16}/iu;

const SETTING_SIGN_RE = /[=:]\s*/u;

// A setting that is commented out, read as if it stood in an `environment`. The value is
// hidden already in most of those with a secret.
const findCommentedSettings = (
  comment: string,
  secrets: readonly Span[]
): Span[] => {
  const from = COMMENT_START_RE.exec(comment)?.[0].length ?? 0;
  const setting = comment.slice(from).trimStart();
  const start = comment.length - setting.length;
  const sign = SETTING_SIGN_RE.exec(setting);
  const value = start + (sign?.index ?? 0) + (sign?.[0].length ?? 0);
  const last = comment.trimEnd().length;

  const isHidden = secrets.some(
    (secret) => secret.start <= value && secret.end >= last
  );

  return sign !== null && !isHidden && SECRET_HINT_RE.test(setting)
    ? findYamlSecrets(COMMENT_BLOCK + setting).map((place) => ({
        end: start + place.end - COMMENT_BLOCK.length,
        start: start + place.start - COMMENT_BLOCK.length,
      }))
    : [];
};

const findSecretsInComments = (
  text: string,
  secrets: readonly Span[]
): Span[] => {
  const shift = text.length - stripLeadingBom(text).length;

  const comments = [...readTokens(text.slice(shift))].flatMap((token) => {
    const start = shift + token.start;

    return isComment(token) ? [{ end: start + token.text.length, start }] : [];
  });

  const valuesByEnd = new Map(secrets.map((secret) => [secret.end, secret]));

  return [
    ...comments.flatMap((comment) =>
      findStringRest(text, comment, valuesByEnd)
    ),
    ...comments.flatMap(({ end, start }) => {
      const comment = text.slice(start, end);
      const found = findCommentSecrets(comment, { isYaml: true });

      return [...found, ...findCommentedSettings(comment, found)].map(
        (place) => ({
          end: start + place.end,
          start: start + place.start,
        })
      );
    }),
    ...comments.flatMap((comment) => findValuesBeside(text, comment)),
    ...findRepeatedSecrets(text, comments, secrets),
  ];
};

/**
 * Masks the lines of a Compose file. YAML can write one value in many ways,
 * so each key, value and list item is read as YAML reads it. The rest is read
 * like the lines of any file, for the comments between them.
 */
export const redactComposeLines = (lines: readonly string[]): string[] => {
  const text = lines.join("\n");

  const values = findYamlSecrets(text);
  const secrets = [...values, ...findSecretsInComments(text, values)];

  // Not what the comments hold. A part of a line that is hidden here changes how the
  // rest of it reads, and the comments are no YAML.
  const rest = hideSpans(text, values).split("\n");

  return maskLines(lines, [...secrets, ...findFileSecrets(rest)]);
};
