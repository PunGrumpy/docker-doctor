import { CST, Parser } from "yaml";

import { parseDockerfile } from "../../src/index";
import type { FuzzInput } from "./scan";

const BOM = "\uFEFF";

const withKeywordTab = (text: string): string => {
  const end = text.indexOf(" ");

  return /^[a-z]+$/iu.test(text.slice(0, Math.max(0, end)))
    ? `${text.slice(0, end)}\t${text.slice(end + 1)}`
    : text;
};

// `USER\troot` for `USER root`, on the line where each instruction starts.
const withDockerfileTabs = (content: string): string => {
  const starts = new Set(parseDockerfile(content).map(({ line }) => line));

  return content
    .split("\n")
    .map((text, index) => (starts.has(index + 1) ? withKeywordTab(text) : text))
    .join("\n");
};

const writeTokens = (tokens: readonly CST.Token[]): string =>
  tokens.map((token) => CST.stringify(token)).join("");

// `image:\tnginx` for `image: nginx`, which YAML reads the same.
const withComposeTabs = (content: string): string => {
  const tokens = [...new Parser().parse(content)];

  // The writer drops a line break between a comment and a token no YAML has.
  if (writeTokens(tokens) !== content) {
    return content;
  }

  for (const token of tokens) {
    if (token.type === "document") {
      CST.visit(token, ({ sep, value }) => {
        const last = sep?.at(-1);

        if (
          last?.type === "space" &&
          sep?.at(-2)?.type === "map-value-ind" &&
          value?.type !== "block-map" &&
          value?.type !== "block-seq"
        ) {
          last.source = "\t";
        }
      });
    }
  }

  return writeTokens(tokens);
};

const withoutFinalNewlines = (content: string): string => {
  let end = content.length;

  while (content[end - 1] === "\n") {
    end -= content[end - 2] === "\r" ? 2 : 1;
  }

  return content.slice(0, end);
};

/** Each spelling that Docker reads as the same file. */
export const respellings = ({
  kind,
  content,
}: FuzzInput): [name: string, content: string][] => {
  const spellings: [string, string][] = [];

  if (!content.startsWith(BOM)) {
    spellings.push(["bom", BOM + content]);
  }

  if (!content.includes("\r")) {
    spellings.push(["crlf", content.replaceAll("\n", "\r\n")]);
  }

  if (content.endsWith("\n")) {
    spellings.push(["no-final-newline", withoutFinalNewlines(content)]);
  } else if (!content.endsWith("\r")) {
    spellings.push(["final-newline", `${content}\n`]);
  }

  try {
    const withTabs = kind === "compose" ? withComposeTabs : withDockerfileTabs;

    spellings.push(["tabs", withTabs(content)]);
  } catch {
    // A file that no reader accepts has no tabs to swap.
  }

  return spellings;
};
