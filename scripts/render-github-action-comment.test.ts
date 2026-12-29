import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { cpuMilliseconds } from "../packages/core/test/cpu-time";
import { createRandom } from "../packages/core/test/random";
import { sanitizeMessage as sanitizeCliMessage } from "../packages/docker-doctor/src/agents/sanitize";
import {
  main,
  readContext,
  readReportText,
  renderFailure,
  renderReport,
  safeLabel,
  sanitizeProse,
  summaryMarker,
} from "./render-github-action-comment.mjs";

interface TestReport {
  diagnostics: {
    category: string;
    file: string;
    help: string;
    line?: number;
    message: string;
    rule: string;
    severity: "error" | "warning" | "info";
  }[];
  failures?: { file: string; message: string }[];
  label: unknown;
  project: { composeFiles: string[]; dockerfiles: string[] };
  schemaVersion: number;
  score: unknown;
  timestamp: string;
}

const HEREDOC_FAILURE = {
  file: "Dockerfile",
  message:
    'Unterminated heredoc: delimiter "EOF" (opened on line 2) never closed. BuildKit rejects this Dockerfile too.',
};

const makeReport = (overrides: Partial<TestReport> = {}): TestReport => ({
  diagnostics: [],
  failures: [],
  label: "Excellent 🏆",
  project: { composeFiles: [], dockerfiles: ["Dockerfile"] },
  schemaVersion: 4,
  score: 100,
  timestamp: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

// A report as schema 3 wrote it, before the failures list existed.
const makeReportWithoutFailures = (
  overrides: Partial<TestReport> = {}
): TestReport => {
  const report = makeReport(overrides);

  delete report.failures;

  return report;
};

const diagnostic = (
  severity: TestReport["diagnostics"][number]["severity"]
): TestReport["diagnostics"][number] => ({
  category: "Security",
  file: "Dockerfile",
  help: "Fix it.",
  line: 1,
  message: `A ${severity} finding.`,
  rule: "docker-doctor/no-root-user",
  severity,
});

// Goes through readReportText like the action does, so every case also
// covers the parsing and normalization of the untrusted report file.
const parseReport = (report: TestReport) => {
  const parsed = readReportText(JSON.stringify(report));

  if (parsed === null) {
    throw new Error("test report failed validation");
  }

  return parsed;
};

const render = (env: Record<string, string>, report: TestReport) =>
  renderReport(
    readContext({
      DOCTOR_HEAD_SHA: "abcdef1234567",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: "o/r",
      ...env,
    }),
    parseReport(report)
  );

const manyFiles = (count: number, directory: string): TestReport => {
  const dockerfiles = Array.from(
    { length: count },
    (_, index) => `${directory}${index}/Dockerfile`
  );

  return makeReport({
    diagnostics: dockerfiles.map((file) => ({
      ...diagnostic("warning"),
      file,
    })),
    label: "Critical 🚨",
    project: { composeFiles: [], dockerfiles },
    score: 0,
  });
};

const fileRows = (body: string): string[] => body.match(/^\| \[/gmu) ?? [];

const dockerfileRow = (body: string): string | undefined =>
  body.split("\n").find((line) => line.startsWith("| [`Dockerfile`]"));

describe("gate and commit status", () => {
  test("a clean report passes with blocking none", () => {
    const { body, outputs } = render({ DOCTOR_BLOCKING: "none" }, makeReport());
    expect(body).toContain("Clean");
    expect(outputs["gate-status"]).toBe("0");
    expect(outputs["status-state"]).toBe("success");
  });

  test("an error fails blocking error and expands the findings", () => {
    const { body, outputs } = render(
      { DOCTOR_BLOCKING: "error" },
      makeReport({ diagnostics: [diagnostic("error")] })
    );

    expect(outputs["gate-status"]).toBe("1");
    expect(outputs["status-state"]).toBe("failure");
    expect(body).toContain("<details open>");
  });

  test("a warning fails blocking warning but not blocking error", () => {
    const report = makeReport({ diagnostics: [diagnostic("warning")] });
    expect(
      render({ DOCTOR_BLOCKING: "error" }, report).outputs["gate-status"]
    ).toBe("0");
    expect(
      render({ DOCTOR_BLOCKING: "warning" }, report).outputs["gate-status"]
    ).toBe("1");
  });

  test.each(["errors", "true"])(
    "an unknown blocking value %p fails a clean report and names the value",
    (blocking) => {
      const { body, outputs } = render(
        { DOCTOR_BLOCKING: blocking },
        makeReport()
      );

      expect(outputs["gate-status"]).toBe("1");
      expect(outputs["status-state"]).not.toBe("success");
      expect(outputs["status-description"]).toBe(
        `Invalid 'blocking' input: "${blocking}" (use none, warning or error)`
      );
      expect(body).toContain("Invalid `blocking` input");
      expect(body).toContain(`\`${blocking}\``);
    }
  );

  test("an unknown blocking value makes the commit status an error on a push", () => {
    const { outputs } = render(
      { DOCTOR_BLOCKING: "errors", GITHUB_EVENT_NAME: "push" },
      makeReport()
    );

    expect(outputs["status-state"]).toBe("error");
  });

  test.each(["<error>", "error|warning"])(
    "the unknown blocking value %p is shown as it was written",
    (blocking) => {
      const { body } = render({ DOCTOR_BLOCKING: blocking }, makeReport());

      expect(body).toContain(
        `**Invalid \`blocking\` input:** \`${blocking}\`.`
      );
    }
  );

  test.each(["Error", " error "])(
    "blocking %p is read as error",
    (blocking) => {
      const failing = render(
        { DOCTOR_BLOCKING: blocking },
        makeReport({ diagnostics: [diagnostic("error")] })
      );

      const clean = render({ DOCTOR_BLOCKING: blocking }, makeReport());

      expect(failing.outputs["gate-status"]).toBe("1");
      expect(failing.outputs["status-description"]).not.toContain("Invalid");
      expect(failing.body).not.toContain("Invalid `blocking` input");
      expect(clean.outputs["gate-status"]).toBe("0");
      expect(clean.outputs["status-state"]).toBe("success");
    }
  );

  test("an unknown blocking value prints one error annotation", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-render-"));
    const write = spyOn(process.stdout, "write").mockImplementation(() => true);
    let printed: string[] = [];

    try {
      main(readContext({ DOCTOR_BLOCKING: "50% errors", RUNNER_TEMP: temp }));
      printed = write.mock.calls.map(([text]) => String(text));
    } finally {
      write.mockRestore();
      fs.rmSync(temp, { force: true, recursive: true });
    }

    const annotations = printed.filter((text) => text.startsWith("::error::"));

    expect(annotations).toEqual([
      `::error::Invalid 'blocking' input: "50%25 errors" (use none, warning or error)\n`,
    ]);
  });

  test("an empty blocking input is read as none", () => {
    const { body, outputs } = render(
      { DOCTOR_BLOCKING: "" },
      makeReport({ diagnostics: [diagnostic("error")] })
    );

    expect(outputs["gate-status"]).toBe("0");
    expect(outputs["status-description"]).not.toContain("Invalid");
    expect(body).not.toContain("Invalid `blocking` input");
  });

  test("an unknown blocking value is escaped and capped where it is shown", () => {
    const blocking = `@team [x](https://e.x) \`a\`\n${"z".repeat(200)}`;

    const { body, outputs } = render(
      { DOCTOR_BLOCKING: blocking },
      makeReport()
    );

    const notice = body.split("\n")[1] ?? "";

    expect(notice).toContain("Invalid `blocking` input");
    // The value sits in a code span its own backticks cannot close.
    expect(notice).toContain("``@team [x](https://e.x) `a` zzz");
    expect(notice).toContain("z…``.");
    expect(notice).not.toContain("z".repeat(100));
    expect(outputs["status-description"]).not.toContain("\n");
    expect(outputs["status-description"].length).toBeLessThanOrEqual(140);
  });
});

describe("incomplete scans", () => {
  test("a file listed in failures is Unanalyzed and fails the check", () => {
    const { body, outputs } = render(
      { DOCTOR_BLOCKING: "none", DOCTOR_EXIT_STATUS: "2" },
      makeReport({ failures: [HEREDOC_FAILURE] })
    );

    expect(body).toContain("Unanalyzed");
    expect(body).toContain("1 file could not be analyzed");
    expect(dockerfileRow(body)).not.toContain("Clean");
    expect(dockerfileRow(body)).toContain("Unterminated heredoc");
    expect(outputs["gate-status"]).toBe("1");
    expect(outputs["status-state"]).toBe("failure");
    expect(outputs["status-description"]).toContain("1 unanalyzed");
  });

  test("the notice and the score stand in paragraphs of their own", () => {
    const { body } = render({}, makeReport({ failures: [HEREDOC_FAILURE] }));

    expect(body).toMatch(
      /\n\n\*\*1 file could not be analyzed\.\*\*.*\n\n\*\*Score:\*\*/u
    );
  });

  test("an unanalyzed file sorts above files with errors", () => {
    const { body } = render(
      { DOCTOR_BLOCKING: "none" },
      makeReport({
        diagnostics: [{ ...diagnostic("error"), file: "api/Dockerfile" }],
        failures: [HEREDOC_FAILURE],
        project: {
          composeFiles: [],
          dockerfiles: ["api/Dockerfile", "Dockerfile"],
        },
      })
    );

    const rows = body.split("\n").filter((line) => line.startsWith("| [`"));
    expect(rows[0]).toContain("Unanalyzed");
    expect(rows[1]).toContain("Error");
  });

  test("a schema 3 report with exit status 2 still fails the check", () => {
    const schema3 = makeReportWithoutFailures({ schemaVersion: 3 });

    const { body, outputs } = render(
      { DOCTOR_BLOCKING: "none", DOCTOR_EXIT_STATUS: "2" },
      schema3
    );

    expect(body).toContain("Some files could not be analyzed");
    expect(outputs["gate-status"]).toBe("1");
    expect(outputs["status-description"]).toContain("scan incomplete");
  });

  test("a schema 3 report with exit status 0 renders as complete", () => {
    const schema3 = makeReportWithoutFailures({ schemaVersion: 3 });

    const { body, outputs } = render(
      { DOCTOR_BLOCKING: "none", DOCTOR_EXIT_STATUS: "0" },
      schema3
    );

    expect(body).not.toContain("could not be analyzed");
    expect(outputs["gate-status"]).toBe("0");
  });

  test("on a push the gate fails but the commit status stays advisory", () => {
    const { outputs } = render(
      { DOCTOR_BLOCKING: "none", GITHUB_EVENT_NAME: "push" },
      makeReport({ failures: [HEREDOC_FAILURE] })
    );

    expect(outputs["gate-status"]).toBe("1");
    expect(outputs["status-state"]).toBe("success");
  });
});

// Schema 6: the CLI analyzed none of the discovered files.
const unscored = (failures: TestReport["failures"]) =>
  makeReport({
    failures,
    label: null,
    project: { composeFiles: ["compose.yaml"], dockerfiles: ["Dockerfile"] },
    schemaVersion: 6,
    score: null,
  });

describe("reports with no score", () => {
  const COMPOSE_FAILURE = {
    file: "compose.yaml",
    message: "Flow sequence in block collection must end with a ]",
  };

  test("every file failed: empty score and label, and an error status", () => {
    const { body, outputs } = render(
      { DOCTOR_BLOCKING: "none", DOCTOR_EXIT_STATUS: "2" },
      unscored([HEREDOC_FAILURE, COMPOSE_FAILURE])
    );

    expect(body).toContain("**No score.**");
    expect(body).not.toContain("/ 100");
    expect(outputs.score).toBe("");
    expect(outputs.label).toBe("");
    expect(outputs["gate-status"]).toBe("1");
    expect(outputs["status-state"]).toBe("error");
    expect(outputs["status-description"]).toBe("No score · 2 unanalyzed");
  });

  test("on a push the status is an error too, not advisory success", () => {
    const { outputs } = render(
      { DOCTOR_EXIT_STATUS: "2", GITHUB_EVENT_NAME: "push" },
      unscored([HEREDOC_FAILURE, COMPOSE_FAILURE])
    );

    expect(outputs["status-state"]).toBe("error");
  });

  test("files with nothing to check pass with no score", () => {
    const { body, outputs } = render(
      { DOCTOR_BLOCKING: "warning", DOCTOR_EXIT_STATUS: "0" },
      unscored([])
    );

    expect(body).toContain(
      "None of the discovered files has anything to check"
    );
    expect(outputs.score).toBe("");
    expect(outputs["gate-status"]).toBe("0");
    expect(outputs["status-state"]).toBe("success");
    expect(outputs["status-description"]).toBe("No score");
  });

  test("an empty project leaves score and label empty", () => {
    const { body, outputs } = render(
      { DOCTOR_BLOCKING: "warning", DOCTOR_EXIT_STATUS: "0" },
      makeReport({
        label: null,
        project: { composeFiles: [], dockerfiles: [] },
        schemaVersion: 6,
        score: null,
      })
    );

    expect(body).toContain("found no Dockerfiles or Compose files");
    expect(outputs.score).toBe("");
    expect(outputs.label).toBe("");
    expect(outputs["status-state"]).toBe("success");
    expect(outputs["status-description"]).toBe(
      "No Dockerfiles or Compose files found"
    );
  });

  test("readReportText accepts a null score only with a null label", () => {
    expect(readReportText(JSON.stringify(unscored([])))?.score).toBeNull();
    expect(
      readReportText(JSON.stringify(makeReport({ score: null })))
    ).toBeNull();
    expect(
      readReportText(JSON.stringify(makeReport({ label: null })))
    ).toBeNull();
  });
});

// Pieces that mean something to markdown, HTML, the table or GitHub, and the
// shapes a broken report has in place of a string.
const PIECES = [
  "\\",
  "|",
  "[",
  "](//x.test)",
  "`",
  "``",
  "```math",
  "*",
  "**",
  "__",
  "~~",
  "$",
  "$$",
  "$A$",
  "$(a)",
  "<img src=x>",
  "</details>",
  "-->",
  "&lt;",
  "&#36;",
  "@a",
  "#1",
  "GH-1",
  "https://x.test",
  "www.x.test",
  "o/r",
  "/pull/1",
  ":",
  ":bug:",
  "abcdef1",
  "CVE-2021-44228",
  "GHSA-jfh8-c2jp-5v3q",
  "\uD800",
  "\u202E",
  "\n",
  "\n\n# ",
  " ",
  " ",
  "a",
  "Dockerfile",
];

const NOT_STRINGS = [
  null,
  7,
  { toString: null },
  [{ toString: null }],
  [],
  true,
  undefined,
];

const SEVERITIES = ["error", "warning", "info", "constructor", null];
const LINES = [1, 40, 0, -1, null, "1](//x.test)", undefined];

const pick = <Item>(random: () => number, items: readonly Item[]): Item =>
  items[Math.floor(random() * items.length)];

const hostileText = (random: () => number): string =>
  Array.from({ length: 1 + Math.floor(random() * 6) }, () =>
    pick(random, PIECES)
  ).join("");

const hostileValue = (random: () => number) =>
  random() < 0.1 ? pick(random, NOT_STRINGS) : hostileText(random);

const hostileReport = (random: () => number): string =>
  JSON.stringify({
    ...makeReport(),
    diagnostics: Array.from({ length: 3 }, () =>
      random() < 0.05
        ? pick(random, NOT_STRINGS)
        : {
            file: hostileValue(random),
            line: pick(random, LINES),
            message: hostileValue(random),
            rule: hostileValue(random),
            severity: pick(random, SEVERITIES),
          }
    ),
    failures: [
      { file: hostileValue(random), message: hostileValue(random) },
      1,
    ],
    project: {
      composeFiles: [hostileValue(random)],
      dockerfiles: [hostileValue(random)],
    },
    timestamp: random() < 0.5 ? makeReport().timestamp : hostileValue(random),
  });

const CELL_COUNT = 4;

// A code span, a backslash escape or an entity, whichever comes first, the way
// markdown reads them. A longer run of backticks opens no code span.
const TOKEN_RE =
  /\\(?<escaped>[\\`*_~|[\]])|(?<!`)(?<fence>`{1,80})(?!`)(?<code>.+?)(?<!`)\k<fence>(?!`)|&(?<entity>lt|amp);/gu;

interface Token {
  isCode: boolean;
  text: string;
}

const readToken = (match: RegExpExecArray): Token => {
  const { code, entity, escaped } = match.groups ?? {};

  if (code !== undefined) {
    const isPadded = /^ .* $/u.test(code) && code.trim() !== "";

    return { isCode: true, text: isPadded ? code.slice(1, -1) : code };
  }

  return { isCode: false, text: escaped ?? (entity === "lt" ? "<" : "&") };
};

const replaceTokens = (
  source: string,
  toText: (token: Token) => string
): string => {
  let result = "";
  let end = 0;

  for (const match of source.matchAll(TOKEN_RE)) {
    result += source.slice(end, match.index) + toText(readToken(match));
    end = match.index + match[0].length;
  }

  return result + source.slice(end);
};

// The text a reader sees once GitHub renders the markdown.
const shownText = (source: string): string =>
  replaceTokens(source, ({ text }) => text);

// A literal character is parked in the private use area, so markdown does not
// read it and what GitHub does with the finished text can still be checked.
const PARK_OFFSET = 0xe0_00;

const park = (source: string): string =>
  replaceTokens(source, ({ isCode, text }) =>
    isCode
      ? " "
      : String.fromCodePoint(PARK_OFFSET + (text.codePointAt(0) ?? 0))
  );

const unpark = (text: string): string =>
  text.replaceAll(/[\uE000-\uE07F]/gu, (char) =>
    String.fromCodePoint((char.codePointAt(0) ?? 0) - PARK_OFFSET)
  );

// Every shape that GitHub turned into something else outside code when its
// markdown API was asked (mode gfm, 2026-12-28). It works on the text that
// markdown leaves, so an escape or an entity stopped none of them, and a code
// span stopped all. CI does not ask again, so this list is taken on trust.
const GITHUB_READS = {
  advisory: /cve-\d{4}-\d{4,}|ghsa(?:-[\da-z]{4}){3}/iu,
  commit: /\b[\da-f]{7,40}\b/u,
  emoji: /:[\w+-]+:/u,
  math: /\$/u,
  mention: /@/u,
  reference: /#\d|gh-\d|\/(?:pull|issues|discussions)\/\d/iu,
  url: /:\/\/|www\./iu,
};

const readByGithub = (text: string): string | undefined =>
  Object.entries(GITHUB_READS).find(([, re]) => re.test(text))?.[0];

const backticks = (count: number): string => "`".repeat(count);

// What the renderer itself writes, once code spans and escapes are gone.
const OWN_MARKDOWN = [
  /!?\[[^[\]]*\]\(https:\/\/(?:github\.com|docker-doctor\.vercel\.app)[^()\s]*\)/gu,
  /^<!-- docker-doctor:summary -->$/gu,
  /^<\/?details(?: open)?>$/gu,
  /^<summary>\d+ issues?<\/summary>$/gu,
  /<relative-time datetime="[^"<>]*">[^<]*<\/relative-time>/gu,
  /^<sub>Scanned by <a href="[^"<>]*">Docker Doctor<\/a> for commit <code>\w*<\/code>\.<\/sub>$/gu,
  /\*\*(?:Score:|\d+ files? could not be analyzed\.| )\*\*/gu,
  /^\| :---.*/gu,
];

// Takes a line apart the way GitHub does: code spans and escapes first, then
// the renderer's own links and tags. Anything left that markdown or GitHub
// reads came from the report.
const liveSyntax = (line: string): string | undefined => {
  let rest = park(line);

  for (const own of OWN_MARKDOWN) {
    rest = rest.replaceAll(own, " ");
  }

  return /[`[\]*~<_]/u.test(rest) ? "markdown" : readByGithub(unpark(rest));
};

const brokenStructure = (report: string): string | undefined => {
  const parsed = readReportText(report);

  if (parsed === null) {
    return "the report was refused";
  }

  const { body } = renderReport(
    readContext({
      DOCTOR_HEAD_SHA: "abcdef1234567",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: "o/r",
    }),
    parsed
  );

  const lines = body.split("\n");

  // GitHub splits a row on every pipe that has no backslash before it.
  const split = lines.find(
    (line) =>
      line.startsWith("|") && line.split(/(?<!\\)\|/u).length !== CELL_COUNT + 2
  );

  return split ?? lines.find((line) => liveSyntax(line) !== undefined);
};

describe("untrusted report fields", () => {
  test("a forged score and label never reach the comment or outputs", () => {
    // readReportText already rejects a string score; renderReport must not
    // rely on that, so this case skips the parser.
    const { body, outputs } = renderReport(
      readContext({ GITHUB_EVENT_NAME: "pull_request" }),
      {
        ...makeReport({ label: "<img src=x>", score: "99](https://evil)" }),
        failures: [],
      }
    );

    expect(body).not.toContain("evil");
    expect(body).not.toContain("<img");
    expect(outputs.score).toBe("0");
    expect(outputs.label).toBe("");
    expect(outputs["status-description"]).not.toContain("evil");
  });

  test("an out-of-range score is clamped to 0-100", () => {
    const { body, outputs } = render({}, makeReport({ score: 1e9 }));
    expect(body).toContain("[100 / 100]");
    expect(outputs.score).toBe("100");
  });

  test("readReportText rejects anything that is not a report", () => {
    expect(readReportText("not json")).toBeNull();
    expect(readReportText("null")).toBeNull();
    expect(readReportText(JSON.stringify({ diagnostics: [] }))).toBeNull();
    expect(
      readReportText(JSON.stringify(makeReport({ score: "100" })))
    ).toBeNull();
  });

  test("readReportText defaults a missing failures list to empty", () => {
    const schema3 = makeReportWithoutFailures();
    expect(readReportText(JSON.stringify(schema3))?.failures).toEqual([]);
  });

  test("sanitizeProse neutralizes markdown, HTML and control characters", () => {
    const sanitized = sanitizeProse("a`b|c<d[e]f\ng\u001B[2Kh");
    expect(sanitized).toBe("a\\`b\\|c&lt;d\\[e\\]f g \\[2Kh");
  });

  // Written as escapes because the characters are invisible in an editor.
  const invisibleSamples = [
    "\u0085",
    "\u2028",
    "\u2029",
    "\u200B",
    "\u200F",
    "\u202A",
    "\u202E",
    "\u2066",
    "\u2069",
    "\uFEFF",
    "\u{E0000}",
    "\u{E0041}",
  ];

  test.each(invisibleSamples)(
    "sanitizeProse and the CLI sanitizer both turn %p into a space",
    (char) => {
      expect(sanitizeProse(`a${char}b`)).toBe("a b");
      expect(sanitizeCliMessage(`a${char}b`)).toBe("a b");
    }
  );

  test("sanitizeProse shows mentions, references and URLs as code", () => {
    expect(
      sanitizeProse(
        "ping @octocat and @org/team about #12, o/r#3 and GH-4 at https://x.test/a|b or www.x.test"
      )
    ).toBe(
      "ping `@octocat` and `@org/team` about `#12,` `o/r#3` and `GH-4` at `https://x.test/a|b` or `www.x.test`"
    );
  });

  test("a pipe in a code span is escaped in a table cell and shown as written in a finding", () => {
    const message = "Downloads https://e.com/a|b.tgz now.";

    const { body } = render(
      {},
      makeReport({
        diagnostics: [{ ...diagnostic("warning"), message }],
        failures: [{ file: "compose.yaml", message }],
        project: {
          composeFiles: ["compose.yaml"],
          dockerfiles: ["Dockerfile"],
        },
      })
    );

    const lines = body.split("\n");

    expect(
      lines.find((line) => line.startsWith("| [`compose.yaml`]"))
    ).toContain("Downloads `https://e.com/a\\|b.tgz` now.");
    expect(lines.find((line) => line.startsWith("- "))).toContain(
      "Downloads `https://e.com/a|b.tgz` now."
    );
  });

  test("sanitizeProse escapes markdown outside the code spans", () => {
    expect(sanitizeProse("a`b [c] <d> @e`f")).toBe(
      "a\\`b \\[c\\] &lt;d> ``@e`f``"
    );
  });

  test("a message cannot mention, reference or link from the comment", () => {
    const message = "Ping @octocat about #1 at https://phish.test.\u202E txet";

    const { body } = render(
      {},
      makeReport({
        diagnostics: [{ ...diagnostic("warning"), message }],
        failures: [{ file: "compose.yaml", message }],
        project: {
          composeFiles: ["compose.yaml"],
          dockerfiles: ["Dockerfile"],
        },
      })
    );

    expect(body).not.toContain("\u202E");
    expect(body).not.toMatch(/[^`]@octocat/u);
    expect(body).not.toMatch(/[^`]#1\b/u);
    expect(body).not.toMatch(/[^`]https:\/\/phish/u);
    expect(body).toContain(
      "Ping `@octocat` about `#1` at `https://phish.test.`"
    );
  });

  test("file links percent-encode #, ? and % in each path segment", () => {
    const file = "svc #1/a#b?c%20(x).dockerfile";

    const { body } = render(
      {},
      makeReport({
        diagnostics: [{ ...diagnostic("warning"), file, line: 3 }],
        project: { composeFiles: [], dockerfiles: [file] },
      })
    );

    expect(body).toContain(
      "](https://github.com/o/r/blob/abcdef1234567/svc%20%231/a%23b%3Fc%2520%28x%29.dockerfile#L3)"
    );
  });

  test.each([
    [
      String.raw`run \[click\](//x.test)`,
      String.raw`run \\\[click\\\](//x.test)`,
    ],
    [String.raw`grep 'a\|b'`, String.raw`grep 'a\\\|b'`],
    ["rm __init__.py *.a*", String.raw`rm \_\_init\_\_.py \*.a\*`],
    ["~~x~~ &lt; `y`", "\\~\\~x\\~\\~ &amp;lt; \\`y\\`"],
  ])(
    "a message keeps every character it was written with: %s",
    (raw, shown) => {
      expect(sanitizeProse(raw)).toBe(shown);
    }
  );

  test("a file name is shown as written in the table and in a finding", () => {
    const file = "app/[id]|<b>/Dockerfile";

    const { body } = render(
      {},
      makeReport({
        diagnostics: [{ ...diagnostic("warning"), file }],
        project: { composeFiles: [], dockerfiles: [file] },
      })
    );

    expect(body).toContain("| [`app/[id]\\|<b>/Dockerfile`](");
    expect(body).toContain("**`app/[id]|<b>/Dockerfile`**");
    expect(body).toContain(" [`app/[id]|<b>/Dockerfile:1`](");
  });

  test("spaces at both ends of a file name stay in its code span", () => {
    const file = " a.dockerfile ";

    const { body } = render(
      {},
      makeReport({ project: { composeFiles: [], dockerfiles: [file] } })
    );

    // Markdown takes one space off each end of a code span.
    expect(body).toContain("| [`  a.dockerfile  `](");
  });

  test("a file name of spaces around a no-break space keeps its spaces", () => {
    const file = " \u00A0 ";

    const { body } = render(
      {},
      makeReport({ project: { composeFiles: [], dockerfiles: [file] } })
    );

    expect(body).toContain("| [`  \u00A0  `](");
  });

  // It is slow, and more reports found no missing guard that 500 did not find.
  test("no report breaks out of the table, a link or a code span", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const problem = brokenStructure(hostileReport(createRandom(seed)));

      expect(problem, `seed ${seed}`).toBeUndefined();
    }
  });

  test("no message or file name reads differently in the comment", () => {
    for (let seed = 1; seed <= 2000; seed += 1) {
      const text = hostileText(createRandom(seed));
      const written = text.replaceAll(/[\n\u202E]+/gu, " ");

      expect(shownText(sanitizeProse(text)), `seed ${seed}`).toBe(written);

      const { body } = render(
        {},
        makeReport({ diagnostics: [{ ...diagnostic("info"), file: text }] })
      );

      const heading = body.split("\n").find((line) => line.startsWith("**`"));

      expect(shownText(heading ?? ""), `seed ${seed}`).toBe(
        `**${written.replaceAll(/\p{Surrogate}/gu, "\uFFFD")}**`
      );
    }
  });

  // GitHub's markdown API turned something in each of these into a formula, an
  // emoji or a link, and left it alone in the form expected here.
  test.each([
    "$BAR$",
    '"/srv/my $A$:/data"',
    "rm $(a) $(b)",
    "$$BAR$$",
    "&#36;BAR&#36;",
    ":bug:",
    ":white_check_mark:",
    ":octocat:",
    ":cn:latest",
    "bbdcf19",
    "(bbdcf1954cc935d2e47d18c0c4ebab0587359727)",
    "CVE-2021-44228",
    "xCVE-2021-44228",
    "GHSA-jfh8-c2jp-5v3q",
    "GH-1",
    "cli/cliGH-1",
    "github.com/cli/cli/pull/1",
    "cli/cli/issues/1",
    "/discussions/1",
  ])("%s is shown in code, where GitHub reads nothing", (text) => {
    const words = text.split(" ").map((word) => {
      const isRead = readByGithub(word.replaceAll("&#36;", "$")) !== undefined;

      return isRead ? `\`${word}\`` : word;
    });

    expect(words.join(" ")).toContain("`");
    expect(sanitizeProse(text)).toBe(words.join(" "));
  });

  test("a backtick is shown as a backtick", () => {
    expect(sanitizeProse("run `x` now")).toBe("run \\`x\\` now");
    expect(sanitizeProse("$`a`$")).toBe("``$`a`$``");
    expect(sanitizeProse("`$A")).toBe("`` `$A ``");
  });

  // GitHub opened a code span on 80 backticks and not on 81.
  test("no code span needs a fence longer than GitHub reads", () => {
    expect(sanitizeProse(`$${backticks(79)}x`)).toBe(
      `${backticks(80)}$${backticks(79)}x${backticks(80)}`
    );
    expect(sanitizeProse(`$${backticks(80)}x`)).toBe(`\`$${"'".repeat(80)}x\``);
  });

  test("the scanned directory is shown as written", () => {
    const { body } = render(
      { DOCTOR_DIRECTORY: "app/[id]_a" },
      makeReport({ project: { composeFiles: [], dockerfiles: [] } })
    );

    expect(body).toContain("Compose files in `app/[id]_a`.");
  });

  test("a message cut inside an emoji ends before it", () => {
    const { body } = render(
      {},
      makeReport({
        diagnostics: [
          { ...diagnostic("info"), message: `${"a".repeat(179)}\u{1F41B} b` },
        ],
      })
    );

    expect(body).toContain(` ${"a".repeat(179)}… `);
  });

  test("a message cut inside a flag ends before it", () => {
    const { body } = render(
      {},
      makeReport({
        diagnostics: [
          {
            ...diagnostic("info"),
            message: `${"a".repeat(178)}\u{1F1FA}\u{1F1F8} b`,
          },
        ],
      })
    );

    expect(body).toContain(` ${"a".repeat(178)}… `);
  });

  test("safeLabel keeps only the known score buckets", () => {
    expect(safeLabel("Good ✅")).toBe("Good");
    expect(safeLabel("Bogus")).toBe("");
  });
});

// The message part of the one finding line in the comment, as a reader sees it.
const shownFinding = (message: string): string | undefined => {
  const { body } = render(
    {},
    makeReport({ diagnostics: [{ ...diagnostic("warning"), message }] })
  );

  const shown = /^- .*?#L1\) (?<shown>.*) `no-root-user`$/mu.exec(body)?.groups
    ?.shown;

  return shown === undefined ? undefined : shownText(shown);
};

const ODD_VALUES = [...NOT_STRINGS, "\uD800", "", -1];

type OddValue = (typeof ODD_VALUES)[number];

const HEALTHY_REPORT = {
  ...makeReport(),
  diagnostics: [diagnostic("error"), diagnostic("warning")],
  failures: [HEREDOC_FAILURE],
};

const withFinding = (finding: Record<string, OddValue>) => ({
  ...HEALTHY_REPORT,
  diagnostics: [{ ...diagnostic("error"), ...finding }, diagnostic("warning")],
});

const withFailure = (failure: Record<string, OddValue>) => ({
  ...HEALTHY_REPORT,
  failures: [{ ...HEREDOC_FAILURE, ...failure }],
});

// Runs the step as the action does and returns the comment it wrote.
const runMain = (report: string): string => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-render-"));

  try {
    const reportFile = path.join(temp, "report.json");
    fs.writeFileSync(reportFile, report);
    main(readContext({ DOCTOR_REPORT_FILE: reportFile, RUNNER_TEMP: temp }));

    return fs.readFileSync(
      path.join(temp, "docker-doctor-comment.md"),
      "utf-8"
    );
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
};

describe("a report with one odd field", () => {
  test.each([
    [
      "a finding",
      (odd: OddValue) => ({
        ...HEALTHY_REPORT,
        diagnostics: [odd, diagnostic("warning")],
      }),
    ],
    ["the file of a finding", (odd: OddValue) => withFinding({ file: odd })],
    ["the line of a finding", (odd: OddValue) => withFinding({ line: odd })],
    [
      "the message of a finding",
      (odd: OddValue) => withFinding({ message: odd }),
    ],
    ["the rule of a finding", (odd: OddValue) => withFinding({ rule: odd })],
    [
      "the severity of a finding",
      (odd: OddValue) => withFinding({ severity: odd }),
    ],
    [
      "the failures list",
      (odd: OddValue) => ({ ...HEALTHY_REPORT, failures: odd }),
    ],
    ["a failure", (odd: OddValue) => ({ ...HEALTHY_REPORT, failures: [odd] })],
    ["the file of a failure", (odd: OddValue) => withFailure({ file: odd })],
    [
      "the message of a failure",
      (odd: OddValue) => withFailure({ message: odd }),
    ],
    [
      "a Dockerfile name",
      (odd: OddValue) => ({
        ...HEALTHY_REPORT,
        project: { composeFiles: [], dockerfiles: [odd] },
      }),
    ],
    [
      "a Compose file name",
      (odd: OddValue) => ({
        ...HEALTHY_REPORT,
        project: { composeFiles: [odd], dockerfiles: [] },
      }),
    ],
    [
      "the timestamp",
      (odd: OddValue) => ({ ...HEALTHY_REPORT, timestamp: odd }),
    ],
  ])("still shows the rest when %s is odd", (_, withOdd) => {
    for (const odd of ODD_VALUES) {
      const comment = runMain(JSON.stringify(withOdd(odd)));

      expect(comment).toContain("<summary>2 issues</summary>");
      expect(comment).toContain("A warning finding.");
    }
  });

  test.each(["diagnostics", "label", "project", "score"])(
    "still writes a comment when %s is odd",
    (field) => {
      for (const odd of ODD_VALUES) {
        expect(
          runMain(JSON.stringify({ ...HEALTHY_REPORT, [field]: odd }))
        ).toStartWith("<!-- docker-doctor:summary -->\n");
      }
    }
  );
});

const readIfWritten = (file: string): string =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";

// The action runs the renderer with Node. Most tests here run it in Bun.
const runInNode = (report: string) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-render-"));

  try {
    const reportFile = path.join(temp, "report.json");
    const summaryFile = path.join(temp, "summary.md");
    fs.writeFileSync(reportFile, report);

    const { exitCode, stderr } = Bun.spawnSync(
      ["node", path.join(import.meta.dir, "render-github-action-comment.mjs")],
      {
        env: {
          DOCTOR_REPORT_FILE: reportFile,
          GITHUB_REPOSITORY: "o/r",
          GITHUB_STEP_SUMMARY: summaryFile,
          PATH: process.env.PATH,
          RUNNER_TEMP: temp,
        },
        stderr: "pipe",
      }
    );

    return {
      comment: readIfWritten(path.join(temp, "docker-doctor-comment.md")),
      exitCode,
      stderr: stderr.toString(),
      summary: readIfWritten(summaryFile),
    };
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
};

test("Node renders a file name and a message that hold half a surrogate pair", () => {
  const file = "a\uD800/Dockerfile";
  const message = "Half \uDC00 a pair.";

  const { comment, exitCode, stderr } = runInNode(
    JSON.stringify(
      makeReport({
        diagnostics: [{ ...diagnostic("warning"), file, message }],
        failures: [{ file: "b\uDC00", message }],
        project: { composeFiles: [], dockerfiles: [file] },
      })
    )
  );

  const problem =
    "scripts/render-github-action-comment.mjs has to replace half of a surrogate pair in each report field. toText does that.";

  expect(stderr, problem).toBe("");
  expect(exitCode, problem).toBe(0);
  expect(comment, problem).toContain("a%EF%BF%BD/Dockerfile#L1)");
  expect(comment, problem).toContain("Half \uFFFD a pair.");
  expect(comment, problem).toContain("[`b\uFFFD`]");
});

describe("the first sentence of a message", () => {
  const ORDER_LAYERS_TAIL = "This invalidates the cache on any code changes.";

  test.each([
    [
      "ADD instruction used for regular files: '. /app'.",
      "COPY is simpler and less prone to magic side effects.",
    ],
    [
      "ADD instruction used for regular files: '. Makefile /app'.",
      "COPY is simpler and less prone to magic side effects.",
    ],
    [
      `ADD instruction used for regular files: './src/. "$APP_HOME"/'.`,
      "COPY is simpler and less prone to magic side effects.",
    ],
    [
      "Running package installation command 'cp -r . /build && npm install' after copying application files (at line 2).",
      ORDER_LAYERS_TAIL,
    ],
    [
      "Running package installation command 'cp . Makefile /x' after copying application files (at line 2).",
      ORDER_LAYERS_TAIL,
    ],
    [
      `Running package installation command '. "$HOME/.env" && npm install' after copying application files (at line 2).`,
      ORDER_LAYERS_TAIL,
    ],
    [
      'Unterminated heredoc: delimiter "EOF" (opened on line 2) never closed.',
      "BuildKit rejects this Dockerfile too.",
    ],
    ["The frontend is not trusted.", "'FROM' is next."],
  ])("a finding shows %p and nothing after it", (first, second) => {
    expect(shownFinding(`${first} ${second}`)).toBe(first);
  });

  test("an unanalyzed file shows its whole first sentence", () => {
    const first = "Cannot read 'COPY . /app' in this file.";

    const { body } = render(
      {},
      makeReport({
        failures: [
          HEREDOC_FAILURE,
          { file: "api/Dockerfile", message: `${first} Check the syntax.` },
        ],
        project: {
          composeFiles: [],
          dockerfiles: ["Dockerfile", "api/Dockerfile"],
        },
      })
    );

    expect(body).toContain("(opened on line 2) never closed.");
    expect(body).not.toContain("BuildKit rejects");
    expect(body).toContain(first);
    expect(body).not.toContain("Check the syntax");
  });

  test.each(["No trailing period", "Pin nginx:1.27 to a digest."])(
    "the single sentence %p is unchanged",
    (message) => {
      expect(shownFinding(message)).toBe(message);
    }
  );

  test("a first sentence over the limit is cut with an ellipsis", () => {
    expect(shownFinding(`${"a".repeat(200)}. Next sentence.`)).toBe(
      `${"a".repeat(180)}…`
    );
  });

  test.each([
    ["letters", "a".repeat(180)],
    ["letters and a last emoji", `${"a".repeat(178)}\u{1F41B}`],
  ])("a message of exactly 180 units of %s is whole", (_, message) => {
    expect(shownFinding(message)).toBe(message);
  });

  // Keeping the joiner would let a message hide text between two emoji.
  test("a joined emoji prints as its members, with no joiner", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    const members = "\u{1F468} \u{1F469} \u{1F467} \u{1F466}";

    expect(shownFinding(`A ${family} b`)).toBe(`A ${members} b`);
  });

  const ACCENT = "\u0301";
  const THAI = "\u0E17\u0E35\u0E48";

  // Each starts with one grapheme of more than 180 units.
  const LONG_GRAPHEMES = [
    ["accents", `a${ACCENT.repeat(300)} b ${THAI}`, `a b ${THAI}…`],
    ["accents on nothing", `${ACCENT.repeat(300)}Pin it`, "Pin it…"],
    ["joiners", `${"\u200D".repeat(300)}Pin it`, "Pin it"],
    ["spaces and accents", `  a${ACCENT.repeat(180)} b`, "a b…"],
    ["variation selectors", `a${"\uFE01".repeat(300)} b`, "a b…"],
    ["Hangul fillers", `${"\u115F".repeat(300)}Pin it`, "Pin it…"],
    ["Hangul", "\u1100".repeat(300), `${"\u1100".repeat(180)}…`],
    [
      "skin tones",
      `\u{1F44D}${"\u{1F3FB}".repeat(300)}`,
      `\u{1F44D}${"\u{1F3FB}".repeat(89)}…`,
    ],
  ];

  test.each(LONG_GRAPHEMES)(
    "a first grapheme of 180 units or more of %s leaves text to read",
    (_, message, shown) => {
      expect(shownFinding(message)).toBe(shown);
    }
  );

  test("Node shows the same text for each long first grapheme", () => {
    const { comment } = runInNode(
      JSON.stringify(
        makeReport({
          diagnostics: LONG_GRAPHEMES.map(([, message]) => ({
            ...diagnostic("warning"),
            message,
          })),
        })
      )
    );

    for (const shown of LONG_GRAPHEMES.map((row) => row[2])) {
      expect(comment).toContain(`#L1) ${shown} \`no-root-user\``);
    }
  });

  test.each([
    ["accents", "\u0301".repeat(200_000)],
    ["spaces", `a.${" ".repeat(200_000)}`],
    ["periods", ".".repeat(200_000)],
    ["quoted periods", "'. ".repeat(66_667)],
  ])("a 200,000 character run of %s renders in linear time", (_, message) => {
    const milliseconds = cpuMilliseconds(() => {
      shownFinding(message);
    });

    expect(milliseconds).toBeLessThan(1000);
  });
});

describe("the findings of one file", () => {
  test("stand by severity and then by line, and one without a line comes first", () => {
    const { body } = render(
      {},
      makeReport({
        diagnostics: [
          { ...diagnostic("warning"), line: 12, message: "On line 12." },
          { ...diagnostic("warning"), line: 1, message: "On line 1." },
          {
            category: "Security",
            file: "Dockerfile",
            help: "Fix it.",
            message: "On the whole file.",
            rule: "docker-doctor/no-root-user",
            severity: "warning",
          },
          { ...diagnostic("error"), line: 20, message: "An error." },
        ],
      })
    );

    const found = [
      ...body.matchAll(
        /^- .*(?<text>An error|On line \d+|On the whole file)/gmu
      ),
    ].map(({ groups }) => groups?.text);

    expect(found).toEqual([
      "An error",
      "On the whole file",
      "On line 1",
      "On line 12",
    ]);
  });

  test.each([
    [["error"], "1 error"],
    [["warning"], "1 warning"],
    [["info"], "1 info"],
    [["error", "warning", "warning", "info"], "1 error, 2 warnings, 1 info"],
    [[], "—"],
  ] as const)("%j are counted as %s", (severities, counts) => {
    const { body } = render(
      {},
      makeReport({ diagnostics: severities.map(diagnostic) })
    );

    expect(dockerfileRow(body)).toContain(` | ${counts} | `);
  });
});

describe("comment size", () => {
  // GitHub rejects an issue comment longer than this.
  const GITHUB_COMMENT_LIMIT = 65_536;

  const context = readContext({
    DOCTOR_HEAD_SHA: "abcdef1234567",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "o/r",
  });

  test("a small report is the same in the comment and the job summary", () => {
    const report = parseReport(
      makeReport({ diagnostics: [diagnostic("warning")] })
    );

    const { body, comment } = renderReport(context, report);

    expect(comment).toBe(body);
  });

  test("a table that is folded but whole says nothing of files left out", () => {
    const { comment } = renderReport(
      context,
      parseReport(manyFiles(21, "svc"))
    );

    expect(comment).toContain("<summary>1 more file</summary>");
    expect(comment).not.toContain("not listed here");
    // The files past 20 and the findings are folded, and each fold ends.
    expect(comment.match(/^<details/gmu)).toHaveLength(2);
    expect(comment.match(/^<\/details>$/gmu)).toHaveLength(2);
  });

  test("a 300-file report drops table rows until the comment fits", () => {
    const report = parseReport(manyFiles(300, "services/svc"));
    const { body, comment, outputs } = renderReport(context, report);

    expect(body.length).toBeGreaterThan(GITHUB_COMMENT_LIMIT);
    expect(fileRows(body)).toHaveLength(300);
    expect(comment.length).toBeLessThanOrEqual(GITHUB_COMMENT_LIMIT);
    expect(comment).toContain("more files not listed here");
    expect(comment).toContain("workflow run has the full table.");
    expect(comment).toContain("**Score:**");
    // The gate and the counts never depend on how much was rendered.
    expect(outputs["warning-count"]).toBe("300");
  });

  // The first 20 files stand in the table that is always open.
  test.each([
    [23, 100],
    [80, 40],
    [160, 0],
  ])("paths of %i more letters leave %i folded rows", (letters, folded) => {
    const report = parseReport(manyFiles(300, `${"d".repeat(letters)}/svc`));
    const { comment } = renderReport(context, report);

    expect(fileRows(comment)).toHaveLength(20 + folded);
    expect(comment).toContain(
      `…and ${280 - folded} more files not listed here.`
    );
  });

  test("very long paths fall back to the score line", () => {
    const report = parseReport(
      manyFiles(300, "long-directory-name-".repeat(15))
    );

    const { comment, outputs } = renderReport(context, report);

    expect(comment.length).toBeLessThanOrEqual(GITHUB_COMMENT_LIMIT);
    expect(comment).toContain("too long for a comment");
    expect(comment).toContain("The job summary of this workflow run has it.");
    expect(comment).toContain("0 errors · 300 warnings");
    expect(outputs["warning-count"]).toBe("300");
  });

  // The runner drops a step summary of more bytes than this
  // (AttachmentSizeLimit in actions/runner, FileCommandManager.cs).
  const GITHUB_SUMMARY_LIMIT = 1_048_576;

  const THAI_DIRECTORY = `${"\u0E01".repeat(60)}/svc`;

  // A Thai letter is one UTF-16 unit and three bytes, and nine in a link. The
  // table of 1,000 such files is under the limit in letters and over it in bytes.
  test.each([
    ["short paths", 5000, "services/svc"],
    ["paths in Thai", 2000, THAI_DIRECTORY],
    ["paths in Thai that fit when letters are counted", 1000, THAI_DIRECTORY],
    ["long paths", 1000, `${"d".repeat(900)}/svc`],
  ])(
    "a job summary of too many files with %s stays under the limit",
    (_, count, directory) => {
      const { body, comment } = renderReport(
        context,
        parseReport(manyFiles(count, directory))
      );

      const listed = fileRows(body).length;
      const bytes = Buffer.byteLength(`${body}\n`);

      expect(bytes).toBeLessThanOrEqual(GITHUB_SUMMARY_LIMIT);
      expect(bytes).toBeGreaterThan(GITHUB_SUMMARY_LIMIT * 0.9);
      expect(body).toContain(
        `…and ${count - listed} more files not listed here. GitHub limits the size of a job summary.`
      );
      expect(body).toContain("**Score:**");
      expect(comment.length).toBeLessThanOrEqual(GITHUB_COMMENT_LIMIT);
      expect(comment).toContain(
        `The job summary of this workflow run lists ${listed} of the ${count} files.`
      );
      expect(comment).not.toContain("full table");
      expect(comment).not.toContain("run has it");
    }
  );

  test("a job summary with no room for a table says so, and the comment does not point to it", () => {
    const { body, comment } = renderReport(
      context,
      parseReport(manyFiles(30, `${"d".repeat(20_000)}/svc`))
    );

    expect(Buffer.byteLength(body)).toBeLessThan(GITHUB_SUMMARY_LIMIT);
    expect(body).toContain("Files not listed here: 30.");
    expect(body).toContain("0 errors · 30 warnings");
    expect(comment).toContain(
      "too long for a comment and for the job summary."
    );
    expect(comment).not.toContain("workflow run");
  });

  test("the step writes the shortened summary under Node", () => {
    const { comment, summary } = runInNode(
      JSON.stringify(manyFiles(5000, "services/svc"))
    );

    const listed = fileRows(summary).length;

    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(
      GITHUB_SUMMARY_LIMIT
    );
    expect(summary).toContain(`…and ${5000 - listed} more files not listed`);
    expect(comment).toContain(`lists ${listed} of the 5000 files.`);
  });
});

describe("renderFailure", () => {
  test("a missing report fails the check", () => {
    const { body, outputs } = renderFailure(
      readContext({ GITHUB_EVENT_NAME: "pull_request" })
    );

    expect(body).toContain("could not produce a scan report");
    expect(body).toContain(
      '<a href="https://github.com/PunGrumpy/docker-doctor/issues/new">open an issue</a>'
    );
    expect(outputs["gate-status"]).toBe("1");
    expect(outputs["status-state"]).toBe("failure");
  });

  test("a missing report leaves the score and label empty", () => {
    const { outputs } = renderFailure(
      readContext({ GITHUB_EVENT_NAME: "pull_request" })
    );

    expect(outputs.score).toBe("");
    expect(outputs.label).toBe("");
    expect(outputs["gate-status"]).toBe("1");
    expect(outputs["status-state"]).toBe("failure");
  });

  test("on a push a missing report leaves the score empty and stays advisory", () => {
    const { outputs } = renderFailure(
      readContext({ GITHUB_EVENT_NAME: "push" })
    );

    expect(outputs.score).toBe("");
    expect(outputs["status-state"]).toBe("success");
  });
});

describe("one comment and one status per directory", () => {
  test("the repository root keeps the marker and context earlier releases used", () => {
    const { body, outputs } = render({ DOCTOR_DIRECTORY: "." }, makeReport());

    expect(body.split("\n")[0]).toBe("<!-- docker-doctor:summary -->");
    expect(outputs["status-context"]).toBe("Docker Doctor");
  });

  test("a subdirectory gets its own marker and context", () => {
    for (const directory of ["services/api", "./services/api/"]) {
      const { body, outputs } = render(
        { DOCTOR_DIRECTORY: directory },
        makeReport()
      );

      expect(body.split("\n")[0]).toBe(
        "<!-- docker-doctor:summary:services/api -->"
      );
      expect(outputs["status-context"]).toBe("Docker Doctor (services/api)");
    }
  });

  test("a failed scan of a subdirectory still uses that directory's marker", () => {
    const ctx = readContext({ DOCTOR_DIRECTORY: "services/api" });
    const { body, outputs } = renderFailure(ctx);

    expect(body.split("\n")[0]).toBe(summaryMarker(ctx));
    expect(outputs["status-context"]).toBe("Docker Doctor (services/api)");
  });

  test("a directory name cannot end the marker's HTML comment", () => {
    const marker = summaryMarker(readContext({ DOCTOR_DIRECTORY: "a-->b" }));

    expect(marker).toBe("<!-- docker-doctor:summary:a--%3Eb -->");
  });
});

describe("links for an absolute directory", () => {
  const workspace = path.join(os.tmpdir(), "repo");
  const report = makeReport({ diagnostics: [diagnostic("warning")] });

  test("a directory under the workspace links by its path from the root", () => {
    const { body, outputs } = render(
      {
        DOCTOR_DIRECTORY: path.join(workspace, "services", "api"),
        GITHUB_WORKSPACE: workspace,
      },
      report
    );

    expect(body).toContain(
      "(https://github.com/o/r/blob/abcdef1234567/services/api/Dockerfile#L1)"
    );
    expect(body).not.toContain(workspace);
    expect(body.split("\n")[0]).toBe(
      "<!-- docker-doctor:summary:services/api -->"
    );
    expect(outputs["status-context"]).toBe("Docker Doctor (services/api)");
  });

  test("the workspace itself is the repository root", () => {
    const { body } = render(
      { DOCTOR_DIRECTORY: workspace, GITHUB_WORKSPACE: workspace },
      report
    );

    expect(body).toContain("/blob/abcdef1234567/Dockerfile#L1)");
    expect(body.split("\n")[0]).toBe("<!-- docker-doctor:summary -->");
  });

  test("a directory outside the workspace shows plain paths", () => {
    for (const directory of [path.join(os.tmpdir(), "elsewhere"), "../other"]) {
      const { body } = render(
        { DOCTOR_DIRECTORY: directory, GITHUB_WORKSPACE: workspace },
        report
      );

      expect(body).not.toContain("/blob/");
      expect(body).toContain("`Dockerfile:1`");
    }
  });
});
