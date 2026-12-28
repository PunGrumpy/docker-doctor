import { createHash } from "node:crypto";
import type { Hash } from "node:crypto";

import type { ParsedNode } from "yaml";
import { isAlias, isMap, isScalar, isSeq } from "yaml";

import { isText, placeText } from "../parsers/compose-text";
import {
  getEscapeCharacter,
  withoutLineEnd,
} from "../parsers/dockerfile-directives";
import {
  parseDockerfile,
  textBeforeEscape,
} from "../parsers/dockerfile-parser";
import { extensionOf, hasDockerfilePrefix } from "../parsers/dockerfile-start";
import { parseComposeYaml } from "../parsers/go-yaml";
import { readInlineOrNull } from "../parsers/inline-dockerfile";
import { copyFinding } from "../rules/finding-identity";
import { allComposeRules, findRule } from "../rules/index";
import type {
  Diagnostic,
  DockerfileInstruction,
  FingerprintedDiagnostic,
} from "../types/index";
import { isSubjectSecretKey } from "./fingerprint-secrets";
import { redactSubject } from "./redact-subject";

// 64 bits. A collision needs billions of findings in one project.
const FINGERPRINT_LENGTH = 16;
const SEPARATOR = "\u0000";
const WHITESPACE_RUN = /\s+/gu;
const LINE_BREAK = /\r?\n/u;
const REDACTED = "***";

const COMPOSE_RULE_KEYS = new Set(allComposeRules.map((rule) => rule.key));

const YAML_EXTENSIONS: ReadonlySet<string> = new Set(["yaml", "yml"]);

// The Dockerfile rules judge the builds of a Compose file as well.
const isComposeFinding = ({ file, rule }: Diagnostic): boolean =>
  COMPOSE_RULE_KEYS.has(rule) ||
  (YAML_EXTENSIONS.has(extensionOf(file)) && !hasDockerfilePrefix(file));

// What a finding points at, in words that survive an edit elsewhere in the
// file. The line number and the message do not: messages quote line numbers.
type SubjectAt = (line: number) => string;

const collapse = (text: string): string =>
  text.replaceAll(WHITESPACE_RUN, " ").trim();

// A YAML node as text, keys sorted and the value under any secret-named key
// masked, so comments, key order and a rotated secret leave it unchanged.
// redactSubject cannot mask the joined text, because its mapping pattern
// needs each key at the start of a line.
const canonicalText = (node: ParsedNode | null): string => {
  if (isMap(node)) {
    const entries = node.items.map((pair) => {
      const key = isScalar(pair.key) ? String(pair.key.value) : "";

      const value = isSubjectSecretKey(key)
        ? REDACTED
        : canonicalText(pair.value);

      return `${JSON.stringify(key)}:${value}`;
    });

    return `{${entries.toSorted().join(",")}}`;
  }

  if (isSeq(node)) {
    return `[${node.items.map(canonicalText).join(",")}]`;
  }

  if (isScalar(node)) {
    return JSON.stringify(node.value) ?? "null";
  }

  return isAlias(node) ? `*${node.source}` : "null";
};

const itemName = (item: ParsedNode): string =>
  isScalar(item) ? String(item.value) : canonicalText(item);

const keyName = (key: ParsedNode): string =>
  isScalar(key) || isAlias(key) ? itemName(key) : "";

// The instruction as its lines spell it, with a blank for each line break. The
// parser joins a word that goes on in the next line, and it leaves a `--` out.
// The fingerprints in a saved baseline know neither.
const spelledText = (
  { args, heredocHeader = args, heredocStart, raw }: DockerfileInstruction,
  escapeCharacter: string
): string => {
  const header = raw
    .split("\n")
    .slice(0, heredocStart)
    .map((rawLine) => {
      const line = withoutLineEnd(rawLine);

      return (textBeforeEscape(line, escapeCharacter) ?? line).trim();
    })
    .join(" ");

  // The keyword may stand below a line that holds only the escape character.
  return header.trimStart() + args.slice(heredocHeader.length);
};

const KEYWORD_RE = /^[a-z]+/iu;

// The instruction that starts on the line. A finding on any other line, such as
// the `# syntax=` directive, is named by the text of that line.
const dockerfileSubjects = (content: string, file: string): SubjectAt => {
  const escapeCharacter = getEscapeCharacter(content, file);

  const instructions = new Map(
    parseDockerfile(content, file).map((inst) => [
      inst.line,
      spelledText(inst, escapeCharacter).replace(KEYWORD_RE, inst.instruction),
    ])
  );

  const lines = content.split(LINE_BREAK);

  return (line) => collapse(instructions.get(line) ?? lines[line - 1] ?? "");
};

// A mapping key or a list item, under its parent. Naming every item at every
// depth up front costs time cubic in the depth of a nested file, so a path
// is named only when a finding's line asks for it, and once.
interface PathStep {
  name: () => string;
  parent: PathStep | undefined;
  path?: string;
}

const pathName = (step: PathStep): string => {
  step.path ??=
    step.parent === undefined
      ? step.name()
      : `${pathName(step.parent)}${SEPARATOR}${step.name()}`;

  return step.path;
};

interface TextBlock {
  first: number;
  step: PathStep;
  subjects?: SubjectAt;
  text: string;
}

const inlineSubjects = (written: string): SubjectAt => {
  const dockerfile = readInlineOrNull(written);

  if (dockerfile !== null) {
    return dockerfileSubjects(dockerfile.text, "");
  }

  // The text is a Dockerfile only with the values of the `.env` file.
  const lines = written.split("\n");

  return (line) => collapse(lines[line - 1] ?? "");
};

// The outermost key or list item that starts on the line, as a path from the
// document root. A list item is named by its parsed value, not its position
// or source text, so an item inserted above it, a comment inside it or a
// reordered key leaves its name alone.
//
// A line of a literal block is named by the instruction of the Dockerfile that
// the block holds, or by the block alone for a finding about the whole of it.
const composeSubjects = (content: string, isWhole: boolean): SubjectAt => {
  const { documents, lineCounter } = parseComposeYaml(content);
  const steps = new Map<number, PathStep>();
  const blocks = new Map<number, TextBlock>();

  const record = (node: ParsedNode, step: PathStep): void => {
    const { line } = lineCounter.linePos(node.range[0]);

    if (!steps.has(line)) {
      steps.set(line, step);
    }
  };

  const walk = (node: ParsedNode | null, parent?: PathStep): void => {
    if (isText(node) && parent !== undefined) {
      const { line: first, literalLines = 0 } = placeText(
        node,
        undefined,
        lineCounter
      );

      const block = { first, step: parent, text: node.value };

      for (let line = first; line < first + literalLines; line += 1) {
        blocks.set(line, block);
      }
    } else if (isMap(node)) {
      for (const pair of node.items) {
        const step = { name: () => keyName(pair.key), parent };

        record(pair.key, step);
        walk(pair.value, step);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        const step = { name: () => itemName(item), parent };

        record(item, step);
        walk(item, step);
      }
    }
  };

  for (const doc of documents) {
    walk(doc.contents);
  }

  return (line) => {
    const step = steps.get(line);
    const block = blocks.get(line);

    if (step !== undefined || block === undefined) {
      return step === undefined ? "" : pathName(step);
    }

    const path = pathName(block.step);

    if (isWhole) {
      return path;
    }

    block.subjects ??= inlineSubjects(block.text);

    return `${path}${SEPARATOR}${block.subjects(line - block.first + 1)}`;
  };
};

// The masked text of a line, worked out once. One `ENV` can hold thousands of
// secrets, each a finding on its line.
const maskedSubjects = (subjectAt: SubjectAt): SubjectAt => {
  const masked = new Map<number, string>();

  return (line) => {
    const subject = masked.get(line) ?? redactSubject(subjectAt(line));

    masked.set(line, subject);

    return subject;
  };
};

// The findings that share a rule, a file and a subject, with the hash of the
// three. A copy of it takes in the occurrence, so a long subject is hashed once
// and not for each finding.
interface FindingGroup {
  hash: Hash;
  size: number;
}

const nextFingerprint = (group: FindingGroup): string => {
  const occurrence = group.size;

  group.size += 1;

  return group.hash
    .copy()
    .update(String(occurrence))
    .digest("hex")
    .slice(0, FINGERPRINT_LENGTH);
};

/**
 * Gives each finding a key that stays the same across scans while the code it
 * points at is unchanged: a hash of the rule, the file, the subject (the
 * Dockerfile instruction or Compose key path at the finding's line) and an
 * occurrence index among findings that share all three. Rules marked
 * `anchor: "file"` have an empty subject, or the setting that holds the text when a
 * Compose file holds the Dockerfile. A Compose list item that is a
 * mapping is named by its parsed value with secret-named values masked, and
 * every subject passes through redactSubject, so a rotated secret leaves the
 * fingerprint alone.
 */
export const fingerprintDiagnostics = (
  diagnostics: readonly Diagnostic[],
  fileContents: Readonly<Record<string, string>>
): FingerprintedDiagnostic[] => {
  const subjectsByFile = new Map<string, SubjectAt>();

  const subjectOf = (diagnostic: Diagnostic): string => {
    const content = fileContents[diagnostic.file];

    const isWhole = findRule(diagnostic.rule)?.anchor === "file";
    const isCompose = isComposeFinding(diagnostic);

    // A Compose file can hold many Dockerfiles, so it does not name one.
    if (
      diagnostic.line === undefined ||
      content === undefined ||
      (isWhole && !isCompose)
    ) {
      return "";
    }

    const reader = [diagnostic.file, isWhole].join(SEPARATOR);
    let subjects = subjectsByFile.get(reader);

    if (subjects === undefined) {
      subjects = maskedSubjects(
        isCompose
          ? composeSubjects(content, isWhole)
          : dockerfileSubjects(content, diagnostic.file)
      );
      subjectsByFile.set(reader, subjects);
    }

    return subjects(diagnostic.line);
  };

  const groupsByKey = new Map<string, FindingGroup>();
  const groupsByLine = new Map<string, FindingGroup>();

  const groupOf = (diagnostic: Diagnostic): FindingGroup => {
    const { file, line, rule } = diagnostic;
    const place = [rule, file, line].join(SEPARATOR);
    const known = groupsByLine.get(place);

    if (known !== undefined) {
      return known;
    }

    const key = [rule, file, subjectOf(diagnostic)].join(SEPARATOR);

    const group = groupsByKey.get(key) ?? {
      hash: createHash("sha256").update(`${key}${SEPARATOR}`),
      size: 0,
    };

    groupsByKey.set(key, group);
    groupsByLine.set(place, group);

    return group;
  };

  const entries = diagnostics.map((diagnostic) => ({
    diagnostic,
    fingerprint: "",
  }));

  // Occurrences count in line order, not in the order the rules ran.
  const byLine = entries.toSorted(
    (a, b) => (a.diagnostic.line ?? 0) - (b.diagnostic.line ?? 0)
  );

  for (const entry of byLine) {
    entry.fingerprint = nextFingerprint(groupOf(entry.diagnostic));
  }

  return entries.map(({ diagnostic, fingerprint }) =>
    copyFinding(diagnostic, { fingerprint })
  );
};
