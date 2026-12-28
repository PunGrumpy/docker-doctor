/**
 * Renders a Docker Doctor JSON report into the sticky PR comment body,
 * mirrors it to the job summary, and writes step outputs (including the
 * gate status the final action step exits with and the state/description
 * the commit-status step posts).
 *
 * Inputs (env): DOCTOR_REPORT_FILE, DOCTOR_DIRECTORY, DOCTOR_BLOCKING,
 * DOCTOR_HEAD_SHA, DOCTOR_EXIT_STATUS, plus the standard GITHUB_* /
 * RUNNER_TEMP runner vars. All of them are read in readContext.
 */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/**
 * The report fields this renderer reads. The report file is untrusted.
 * readReportText checks only the structure the renderer relies on, and the
 * score and label stay unknown until safeScore and safeLabel clean them.
 *
 * @typedef {{ file: string; line?: number; message: string; rule: string; severity: string }} ReportDiagnostic
 * @typedef {{ file: string; message: string }} ReportFailure
 * @typedef {{ composeFiles: string[]; dockerfiles: string[] }} ReportProject
 * @typedef {{
 *   diagnostics: ReportDiagnostic[];
 *   failures: ReportFailure[];
 *   label: unknown;
 *   project: ReportProject;
 *   score: unknown;
 *   timestamp: string;
 * }} Report
 * @typedef {ReturnType<typeof readContext>} ActionContext
 * @typedef {ReturnType<typeof stepOutputs>} StepOutputs
 */

const MARKER = "<!-- docker-doctor:summary -->";
const STATUS_CONTEXT = "Docker Doctor";
const SITE_URL = "https://docker-doctor.vercel.app";
const MAX_TABLE_ROWS = 20;
const MAX_FINDING_LINES = 50;
const MAX_MESSAGE_LENGTH = 180;
const SHORT_SHA_LENGTH = 7;
const MAX_SCORE = 100;

// The CLI exits 2 when it could not read or parse a discovered file.
const SCAN_INCOMPLETE_EXIT_STATUS = "2";

// GitHub rejects an issue comment longer than 65,536 characters. The margin
// covers characters GitHub counts as more than one.
const MAX_COMMENT_LENGTH = 60_000;

// How many rows the collapsed "more files" table may hold, tried in order
// until the comment fits.
const OVERFLOW_ROW_STEPS = [Number.POSITIVE_INFINITY, 100, 40, 0];

// The runner uploads nothing of a step summary over 1,048,576 bytes and
// prints an error in its place. The margin covers the lines around the
// collapsed table.
const MAX_SUMMARY_BYTES = 1_000_000;

const BLOCKING_LEVELS = new Set(["none", "warning", "error"]);

// How much of an invalid `blocking` value the comment, the commit status
// and the annotation repeat back.
const MAX_BLOCKING_ECHO_LENGTH = 40;

// "services/api/" and "./services/api" name the same directory, so they
// must give the same comment marker and status context.
/** @type {(directory: string) => string} */
const normalizeDirectory = (directory) => {
  const normalized = path.posix.normalize(directory.split(path.sep).join("/"));

  return normalized.length > 1 ? normalized.replace(/\/$/u, "") : normalized;
};

// The directory input may be absolute, such as
// `${{ github.workspace }}/services/api`. Links and the comment marker need
// its path from the repository root. A directory outside the checkout has
// no page on GitHub, so its files are not linked.
/** @type {(directory: string, workspace: string) => { inRepository: boolean; scanDirectory: string }} */
const locateDirectory = (directory, workspace) => {
  const fromRoot = path.relative(workspace, path.resolve(workspace, directory));

  const outside =
    fromRoot === ".." ||
    fromRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(fromRoot);

  return {
    inRepository: !outside,
    scanDirectory: normalizeDirectory(outside ? directory : fromRoot),
  };
};

export const readContext = (env = process.env) => {
  const workspace = env.GITHUB_WORKSPACE ?? "";

  const { inRepository, scanDirectory } = locateDirectory(
    env.DOCTOR_DIRECTORY ?? "",
    workspace === "" ? process.cwd() : workspace
  );

  const blockingInput = (env.DOCTOR_BLOCKING ?? "").trim();

  return {
    blocking: blockingInput === "" ? "none" : blockingInput.toLowerCase(),
    blockingInput,
    exitStatus: env.DOCTOR_EXIT_STATUS ?? "",
    githubOutput: env.GITHUB_OUTPUT ?? "",
    headSha: env.DOCTOR_HEAD_SHA ?? "",
    inRepository,
    isPullRequest: env.GITHUB_EVENT_NAME === "pull_request",
    reportFile: env.DOCTOR_REPORT_FILE ?? "",
    repository: env.GITHUB_REPOSITORY ?? "",
    runnerTemp: env.RUNNER_TEMP ?? ".",
    scanDirectory,
    serverUrl: env.GITHUB_SERVER_URL ?? "https://github.com",
    stepSummary: env.GITHUB_STEP_SUMMARY ?? "",
  };
};

// Diagnostic messages and file paths embed content from the scanned repo.
// Rule messages quote Dockerfile lines. Everything interpolated into the
// comment body or step outputs must pass through one of these.
//
// Characters a reader cannot see become a space. These are C0 and C1
// controls (Cc, including newlines, ANSI escapes and NEL), format
// characters (Cf), and the line and paragraph separators. Cf covers
// zero-width characters, bidi embeddings, overrides and isolates, the BOM
// and the assigned tag characters. The CLI sanitizer in
// packages/docker-doctor/src/agents/sanitize.ts uses the same class. The
// renderer test checks that both strip the same samples.
const INVISIBLE_CHARS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}]+/gu;

/** @type {(value: unknown) => string} */
const stripInvisible = (value) =>
  String(value).replaceAll(INVISIBLE_CHARS_RE, " ");

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Accents and other marks, and the letters that print nothing, such as the
// Hangul fillers.
const UNREADABLE_CHARS_RE = /[\p{M}\p{Default_Ignorable_Code_Point}]+/gu;

// Counts UTF-16 units and cuts between graphemes, so a flag or an accented
// letter is shown whole or not at all. A joined emoji is one grapheme too, but
// stripInvisible takes its joiners out, so a family prints as its members.
//
// A letter under hundreds of accents is one grapheme that never fits. It is
// shown without them, so the text after it can be read.
/** @type {(text: string, maxLength: number) => string} */
const truncate = (text, maxLength) => {
  if (text.length <= maxLength) {
    return text;
  }

  let kept = "";

  for (const { segment } of GRAPHEMES.segment(text)) {
    const parts =
      segment.length > maxLength
        ? segment.replaceAll(UNREADABLE_CHARS_RE, "")
        : [segment];

    for (const part of parts) {
      if (kept.length + part.length > maxLength) {
        return `${kept}…`;
      }

      kept += part;
    }
  }

  return `${kept}…`;
};

// Neutralizes markdown and HTML structure. The backslash is in the list
// because a message that already holds `\[` would otherwise come out as `\\[`,
// an escaped backslash and a live bracket.
/** @type {(text: string) => string} */
const escapeMarkdown = (text) =>
  text
    .replaceAll(/&(?=#?\w+;)/gu, "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(/[\\`*_~|[\]]/gu, String.raw`\$&`);

// GitHub reads these in the text that is left after markdown, so a backslash
// or an HTML entity does not stop them, and only code does. Its markdown API
// confirmed each one. A message word that holds one is shown as inline code.
const WORD_SPLIT_RE = /(?<space>\s+)/u;

const GITHUB_SYNTAX = [
  // @user, @org/team, #123, a@b.test, and math such as $A$ or $`A`$
  /[@#$]/u,
  /:\/\/|www\./iu,
  // :bug:
  /:[\w+-]+:/u,
  // A commit of this repository
  /\b[\da-f]{7,40}\b/u,
  /gh-\d|cve-\d|ghsa-\w/iu,
  // github.com/owner/repo/pull/1, with or without the host
  /\/(?:pull|issues|discussions)\/\d/iu,
];

/** @type {(word: string) => boolean} */
const isGithubSyntax = (word) => GITHUB_SYNTAX.some((re) => re.test(word));

// Markdown opens no code span on a longer run of backticks than this, so a
// run that needs a longer fence is shown as quotes.
const MAX_FENCE_LENGTH = 80;

/** @type {(run: string) => string} */
const quoteLongRun = (run) =>
  run.length < MAX_FENCE_LENGTH ? run : "'".repeat(run.length);

/** @type {(text: string) => string} */
const fenceFor = (text) => {
  let longest = 0;

  for (const [run] of text.matchAll(/`+/gu)) {
    longest = Math.max(longest, run.length);
  }

  return "`".repeat(longest + 1);
};

// A backtick at either end would join the fence, so such a text is padded.
// Markdown takes one space off each end when a code span has both, so a text
// with its own space at both ends is padded too. A pipe is for the caller: a
// table cell splits on one even inside code, and the backslash that stops it
// is shown anywhere else.
/** @type {(value: unknown) => string} */
const codeSpan = (value) => {
  const text = stripInvisible(value).replaceAll(/`+/gu, quoteLongRun) || " ";

  const fence = fenceFor(text);

  const needsPadding =
    /^`|`$/u.test(text) || (/^ .* $/u.test(text) && /[^ ]/u.test(text));

  return needsPadding ? `${fence} ${text} ${fence}` : fence + text + fence;
};

/** @type {(value: unknown) => string} */
const cellCodeSpan = (value) =>
  codeSpan(String(value).replaceAll("|", String.raw`\|`));

/** @type {(toCode: (word: string) => string) => (value: unknown) => string} */
const proseWith = (toCode) => (value) =>
  stripInvisible(value)
    .split(WORD_SPLIT_RE)
    .map((part) => (isGithubSyntax(part) ? toCode(part) : escapeMarkdown(part)))
    .join("");

export const sanitizeProse = proseWith(codeSpan);

const sanitizeCellProse = proseWith(cellCodeSpan);

// Each path segment is percent-encoded, so `#`, `?` and `%` in a file name
// stay part of the path instead of starting a fragment or a query.
// encodeURIComponent leaves "(" and ")" alone. An unmatched ")" would still
// close the markdown link early, so those two are mapped as well.
/** @type {(segment: string) => string} */
const encodePathSegment = (segment) =>
  encodeURIComponent(segment).replaceAll("(", "%28").replaceAll(")", "%29");

/** @type {(value: unknown) => string} */
export const encodeUrlPath = (value) =>
  String(value).split("/").map(encodePathSegment).join("/");

// A matrix over directories runs the action once per directory, and each
// run needs its own comment and status or the last one to finish wins. The
// repository root keeps the names earlier releases used, so their comment
// and status update in place. Encoding keeps "-->" in a directory name from
// ending the HTML comment.
/** @type {(ctx: ActionContext) => string} */
export const summaryMarker = (ctx) =>
  ctx.scanDirectory === "."
    ? MARKER
    : `<!-- docker-doctor:summary:${encodeUrlPath(ctx.scanDirectory)} -->`;

/** @type {(ctx: ActionContext) => string} */
const statusContext = (ctx) =>
  ctx.scanDirectory === "."
    ? STATUS_CONTEXT
    : `${STATUS_CONTEXT} (${stripInvisible(ctx.scanDirectory)})`;

// The report JSON is untrusted (fork PR content), so `label` is allowlisted
// rather than passed through — anything outside this set (including
// injected newlines meant to smuggle extra GITHUB_OUTPUT keys) becomes "".
const KNOWN_LABELS = new Set(["Excellent", "Good", "Needs Work", "Critical"]);

/** @type {(label: unknown) => string} */
export const safeLabel = (label) => {
  // CLI labels carry a trailing emoji ("Good ✅") — keep only the text.
  const text = String(label)
    .replaceAll(/[^ -~]/gu, "")
    .trim();

  return KNOWN_LABELS.has(text) ? text : "";
};

// Same reasoning as safeLabel: the score lands in a link, a URL and the
// commit status, so anything that is not a number becomes 0.
/** @type {(score: unknown) => number} */
const safeScore = (score) =>
  Math.min(MAX_SCORE, Math.max(0, Math.trunc(Number(score) || 0)));

/** @type {Record<string, number>} */
const SEVERITY_RANK = { error: 3, info: 1, warning: 2 };

/** @type {(severity: string) => number} */
const severityRank = (severity) => SEVERITY_RANK[severity] ?? 0;

// An unanalyzed file sorts above every file with findings.
const UNANALYZED_RANK = 4;

// Status dots are tiny SVG circles served from the site (same approach as
// Vercel's bot comments — https://vercel.com/static/status/ready.svg).
// Empty alt when a text label sits next to the dot (it is decorative there);
// a real alt only where the dot is the sole severity cue.
/** @type {(kind: string, alt?: string) => string} */
const statusDot = (kind, alt = "") =>
  `![${alt}](${SITE_URL}/status/${kind}.svg)`;

/** @type {Record<string, string>} */
const STATUS_BY_SEVERITY = {
  error: `${statusDot("error")} Error`,
  info: `${statusDot("info")} Info`,
  warning: `${statusDot("warning")} Warning`,
};

/** @type {Record<string, string>} */
const ICON_BY_SEVERITY = {
  error: statusDot("error", "error"),
  info: statusDot("info", "info"),
  warning: statusDot("warning", "warning"),
};

const CLEAN_STATUS = `${statusDot("clean")} Clean`;
const UNANALYZED_STATUS = `${statusDot("error")} Unanalyzed`;

// Score buckets get their own dots, colored to match the badge palette.
/** @type {Record<string, string>} */
const SCORE_DOT_BY_LABEL = {
  Critical: "critical",
  Excellent: "excellent",
  Good: "good",
  "Needs Work": "needs-work",
};

/** @type {(counts: { errors: number; label: unknown; score: number; warnings: number }) => string} */
const scoreLine = ({ errors, label, score, warnings }) => {
  const text = safeLabel(label);
  // Same share URL the CLI prints after a terminal scan.
  const shareUrl = `${SITE_URL}/share?s=${score}&w=${warnings}&e=${errors}`;
  const line = `**Score:** [${score} / 100](${shareUrl})`;

  return text
    ? `${line} · ${statusDot(SCORE_DOT_BY_LABEL[text])} ${text}`
    : line;
};

// The report comes from JSON.parse. For its values, Object(value),
// Number(value) and String(value) return the value itself exactly when it
// is an object, a number or a string, the same answers typeof gives.
// typeof is not used because JavaScript has no type predicate syntax, and
// anti-slop allows typeof only inside a type predicate.
/**
 * @param {unknown} value A value from JSON.parse.
 * @returns {value is Record<string, unknown>} Whether it is an object.
 */
const isObject = (value) => value !== null && Object(value) === value;

// Since schema 6 the score and the label are both null when the CLI
// analyzed no file.
/** @type {(report: Record<string, unknown>) => boolean} */
const hasValidScore = ({ label, score }) =>
  (Number(score) === score && String(label) === label) ||
  (score === null && label === null);

/**
 * @param {unknown} project The report's project field.
 * @returns {project is { composeFiles: unknown[]; dockerfiles: unknown[] }} Whether both file lists are arrays.
 */
const isValidProject = (project) =>
  isObject(project) &&
  Array.isArray(project.dockerfiles) &&
  Array.isArray(project.composeFiles);

/**
 * @param {unknown} parsed The parsed report file.
 * @returns {parsed is { diagnostics: unknown[]; failures?: unknown; label: unknown; project: { composeFiles: unknown[]; dockerfiles: unknown[] }; score: unknown; timestamp?: unknown }} Whether the renderer can read it.
 */
const isValidReport = (parsed) =>
  isObject(parsed) &&
  Array.isArray(parsed.diagnostics) &&
  hasValidScore(parsed) &&
  isValidProject(parsed.project);

// Every text of the report is read through here, so the rest of the renderer
// can use it as it is. An object has no text to show, and String() throws on
// {"toString": null}. encodeURIComponent throws on half of a surrogate pair,
// which JSON can hold as "\ud800".
/** @type {(value: unknown) => string} */
const toText = (value) => {
  /** @type {unknown} */
  const text = isObject(value) ? "" : (value ?? "");

  return String(text).replaceAll(/\p{Surrogate}/gu, "\uFFFD");
};

// Reports from CLIs older than schema 4 have no `failures`; they render as
// complete unless the exit status says otherwise. Entries are coerced rather
// than filtered so a malformed entry still counts as an unanalyzed file.
/** @type {(failures: unknown) => ReportFailure[]} */
const normalizeFailures = (failures) => {
  /** @type {unknown[]} */
  const entries = Array.isArray(failures) ? failures : [];

  return entries.map((failure) => {
    /** @type {Record<string, unknown>} */
    const entry = isObject(failure) ? failure : {};

    return {
      file: toText(entry.file),
      message: toText(entry.message),
    };
  });
};

// A finding is coerced for the same reason. Dropping one would lower the
// counts the gate reads. The line goes into a link, so it must be a number.
/** @type {(diagnostic: unknown) => ReportDiagnostic} */
const normalizeDiagnostic = (diagnostic) => {
  /** @type {Record<string, unknown>} */
  const entry = isObject(diagnostic) ? diagnostic : {};
  const line = Number(toText(entry.line));
  const severity = toText(entry.severity);

  return {
    file: toText(entry.file),
    line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
    message: toText(entry.message),
    rule: toText(entry.rule),
    severity: Object.hasOwn(SEVERITY_RANK, severity) ? severity : "info",
  };
};

/** @type {(text: string) => Report | null} */
export const readReportText = (text) => {
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(text);

    if (!isValidReport(parsed)) {
      return null;
    }

    return {
      diagnostics: parsed.diagnostics.map(normalizeDiagnostic),
      failures: normalizeFailures(parsed.failures),
      label: toText(parsed.label),
      project: {
        composeFiles: parsed.project.composeFiles.map(toText),
        dockerfiles: parsed.project.dockerfiles.map(toText),
      },
      score: parsed.score,
      timestamp: toText(parsed.timestamp),
    };
  } catch {
    return null;
  }
};

/** @type {(ctx: ActionContext) => boolean} */
const hasInvalidBlocking = (ctx) => !BLOCKING_LEVELS.has(ctx.blocking);

/** @type {(ctx: ActionContext) => string} */
const blockingEcho = (ctx) =>
  truncate(stripInvisible(ctx.blockingInput), MAX_BLOCKING_ECHO_LENGTH);

/** @type {(ctx: ActionContext) => string} */
const invalidBlockingMessage = (ctx) =>
  `Invalid 'blocking' input: "${blockingEcho(ctx)}" (use none, warning or error)`;

// Shown first in every comment, so a gate that fails for this reason says
// why on the pull request and not only in the workflow log.
/** @type {(ctx: ActionContext) => string[]} */
const blockingNotice = (ctx) =>
  hasInvalidBlocking(ctx)
    ? [
        `**Invalid \`blocking\` input:** ${codeSpan(blockingEcho(ctx))}. Use \`none\`, \`warning\` or \`error\`. The check fails until the input is fixed.`,
        "",
      ]
    : [];

/** @type {(count: number, word: string) => string} */
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

const INTRO = `The latest Docker Doctor scan for this pull request. Learn more about [Docker Doctor](${SITE_URL}).`;

/** @type {(diagnostics: ReportDiagnostic[], seedFiles?: string[]) => Map<string, ReportDiagnostic[]>} */
const groupByFile = (diagnostics, seedFiles = []) => {
  /** @type {Map<string, ReportDiagnostic[]>} */
  const byFile = new Map(seedFiles.map((file) => [file, []]));

  for (const diagnostic of diagnostics) {
    const list = byFile.get(diagnostic.file) ?? [];
    list.push(diagnostic);
    byFile.set(diagnostic.file, list);
  }

  return byFile;
};

// Messages quote Dockerfile text such as `ADD . /app` or `cp -r src/. "$DIR"`.
// A period ends the sentence only when it touches the text before it, not a
// space, a path separator or a quote opened after a space, and a capital
// letter or a quote starts the next sentence.
const SENTENCE_END_RE = /(?<=[^\s'"`/.]|\S['"`])\.(?=\s+[A-Z'"`])/u;

/** @type {(message: string) => string} */
const shortMessage = (message) => {
  const sentenceEnd = message.search(SENTENCE_END_RE);

  const firstSentence =
    sentenceEnd === -1 ? message : message.slice(0, sentenceEnd + 1);

  // Invisible characters go first, or a run of them would use up the length.
  return truncate(stripInvisible(firstSentence).trim(), MAX_MESSAGE_LENGTH);
};

/** @type {(ctx: ActionContext, code: string, file: string, line?: number) => string} */
const fileLink = (ctx, code, file, line) => {
  if (!ctx.inRepository) {
    return code;
  }

  const joined = path.posix
    .join(ctx.scanDirectory, file.split(path.sep).join("/"))
    .replace(/^(?:\.\/)+/u, "");

  // The CLI omits the line for findings about the whole file.
  const hasLine = Boolean(line);
  const fragment = hasLine ? `#L${line}` : "";

  return `[${code}](${ctx.serverUrl}/${ctx.repository}/blob/${ctx.headSha}/${encodeUrlPath(joined)}${fragment})`;
};

// GitHub-flavored markdown renders <relative-time> natively ("3 hours ago",
// tooltip with the full date). The absolute UTC text inside is the fallback
// for renderers without the element (email notifications, other viewers).
/** @type {(iso: string) => string} */
const formatTimestamp = (iso) => {
  const date = new Date(iso);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  const day = new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
    year: "numeric",
  }).format(date);

  const time = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    hour12: true,
    minute: "2-digit",
    timeZone: "UTC",
  })
    .format(date)
    .replace(" AM", "am")
    .replace(" PM", "pm");

  return `<relative-time datetime="${date.toISOString()}">${day} ${time} UTC</relative-time>`;
};

/** @type {(diagnostics: ReportDiagnostic[]) => string} */
const countSummary = (diagnostics) => {
  /** @type {Record<string, number>} */
  const counts = { error: 0, info: 0, warning: 0 };

  for (const diagnostic of diagnostics) {
    counts[diagnostic.severity] += 1;
  }

  const parts = [
    counts.error > 0 ? plural(counts.error, "error") : "",
    counts.warning > 0 ? plural(counts.warning, "warning") : "",
    counts.info > 0 ? `${counts.info} info` : "",
  ].filter(Boolean);

  return parts.length > 0 ? parts.join(", ") : "—";
};

/**
 * @type {(
 *   ctx: ActionContext,
 *   row: { diagnostics: ReportDiagnostic[]; failureMessage: string | undefined; file: string; updated: string }
 * ) => { markdown: string; worst: number }}
 */
const fileRow = (ctx, { diagnostics, failureMessage, file, updated }) => {
  const link = fileLink(ctx, cellCodeSpan(file), file);

  // A file the CLI could not parse has no diagnostics, which would otherwise
  // make it look clean.
  if (failureMessage !== undefined) {
    return {
      markdown: `| ${link} | ${UNANALYZED_STATUS} | ${sanitizeCellProse(shortMessage(failureMessage))} | ${updated} |`,
      worst: UNANALYZED_RANK,
    };
  }

  let worst = "";
  let worstRank = 0;

  for (const { severity } of diagnostics) {
    const rank = severityRank(severity);

    if (rank > worstRank) {
      worst = severity;
      worstRank = rank;
    }
  }

  const status = worst ? STATUS_BY_SEVERITY[worst] : CLEAN_STATUS;

  return {
    markdown: `| ${link} | ${status} | ${countSummary(diagnostics)} | ${updated} |`,
    worst: worstRank,
  };
};

const TABLE_HEADER = [
  "| File | Status | Issues | Updated |",
  "| :--- | :----- | :----- | :------ |",
];

// Rows are sorted worst first, so the ones a cap leaves out are the files
// with the least to report.
/** @type {(ctx: ActionContext, report: Report) => string[]} */
const buildRows = (ctx, report) => {
  const failureMessages = new Map(
    report.failures.map(({ file, message }) => [file, message])
  );

  const byFile = groupByFile(report.diagnostics, [
    ...report.project.dockerfiles,
    ...report.project.composeFiles,
    ...failureMessages.keys(),
  ]);

  const updated = formatTimestamp(report.timestamp);

  return [...byFile.entries()]
    .map(([file, diagnostics]) =>
      fileRow(ctx, {
        diagnostics,
        failureMessage: failureMessages.get(file),
        file,
        updated,
      })
    )
    .toSorted((a, b) => b.worst - a.worst)
    .map((row) => row.markdown);
};

/** @type {(rows: string[], maxOverflowRows: number, unlistedNote: string) => string[]} */
const buildTable = (rows, maxOverflowRows, unlistedNote) => {
  const lines = [...TABLE_HEADER, ...rows.slice(0, MAX_TABLE_ROWS)];
  const overflow = rows.slice(MAX_TABLE_ROWS);
  const listed = overflow.slice(0, maxOverflowRows);

  if (listed.length > 0) {
    lines.push(
      "",
      "<details>",
      `<summary>${plural(listed.length, "more file")}</summary>`,
      "",
      ...TABLE_HEADER,
      ...listed,
      "",
      "</details>"
    );
  }

  const unlisted = overflow.length - listed.length;

  if (unlisted > 0) {
    lines.push(
      "",
      `…and ${plural(unlisted, "more file")} not listed here. ${unlistedNote}`
    );
  }

  return lines;
};

/** @type {(line: number | undefined) => number} */
const lineOrZero = (line) => line ?? 0;

/** @type {(ctx: ActionContext, diagnostic: ReportDiagnostic) => string} */
const findingLine = (ctx, diagnostic) => {
  const hasLine = Boolean(diagnostic.line);

  const location = hasLine
    ? `${diagnostic.file}:${diagnostic.line}`
    : diagnostic.file;

  const rule = diagnostic.rule.replace(/^docker-doctor\//u, "");

  return `- ${ICON_BY_SEVERITY[diagnostic.severity] ?? "•"} ${fileLink(ctx, codeSpan(location), diagnostic.file, diagnostic.line)} ${sanitizeProse(shortMessage(diagnostic.message))} ${codeSpan(rule)}`;
};

/** @type {(ctx: ActionContext, report: Report, hasErrors: boolean) => string[]} */
const findingsSection = (ctx, report, hasErrors) => {
  const sorted = [...report.diagnostics].toSorted(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      severityRank(b.severity) - severityRank(a.severity) ||
      lineOrZero(a.line) - lineOrZero(b.line)
  );

  const byFile = groupByFile(sorted.slice(0, MAX_FINDING_LINES));

  const groups = [...byFile.entries()].map(
    ([file, diagnostics]) =>
      `**${codeSpan(file)}**\n${diagnostics.map((d) => findingLine(ctx, d)).join("\n")}`
  );

  const overflow = sorted.length - MAX_FINDING_LINES;

  if (overflow > 0) {
    groups.push(`…and ${plural(overflow, "more finding")} not shown.`);
  }

  // Auto-expand when there are errors so they are never buried.
  return [
    hasErrors ? "<details open>" : "<details>",
    `<summary>${plural(sorted.length, "issue")}</summary>`,
    "",
    groups.join("\n\n"),
    "",
    "</details>",
  ];
};

/** @type {(incomplete: boolean) => string} */
const noScoreNotice = (incomplete) =>
  incomplete
    ? "**No score.** None of the discovered files could be analyzed. See the workflow log for the parser output."
    : "**No score.** None of the discovered files has anything to check. A Dockerfile needs an instruction, and a Compose file needs a service, a top-level `models` entry or a `version` key.";

// With a schema-4 report the failures name the files. An older CLI only
// signals an incomplete scan through its exit status.
/** @type {(failureCount: number) => string} */
const incompleteNotice = (failureCount) =>
  failureCount > 0
    ? `**${plural(failureCount, "file")} could not be analyzed.** The score covers only the files that were. See the workflow log for the parser output.`
    : "**Some files could not be analyzed** (Docker Doctor exited with status 2). The score covers only the files that were. See the workflow log.";

/** @type {(ctx: ActionContext) => string} */
const footer = (ctx) => {
  const shortSha = ctx.headSha.slice(0, SHORT_SHA_LENGTH);

  return `<sub>Scanned by <a href="${SITE_URL}">Docker Doctor</a> for commit <code>${shortSha}</code>.</sub>`;
};

// Pushes are advisory. Findings never mark a default-branch commit red. On
// a pull request the status mirrors the gate step so the two never disagree.
// A scan whose files all failed has no result to be advisory about, so it
// is an error on every event. So is a run whose `blocking` input is invalid:
// a mistyped gate must not pass as advisory.
/** @type {(ctx: ActionContext, gate: { gate: string; incomplete: boolean; score: unknown }) => string} */
const statusState = (ctx, { gate, incomplete, score }) => {
  if (hasInvalidBlocking(ctx) || (score === null && incomplete)) {
    return "error";
  }

  return ctx.isPullRequest && gate !== "0" ? "failure" : "success";
};

/**
 * @param {ActionContext} ctx The run's context.
 * @param {{
 *   description: string;
 *   errors: unknown;
 *   gate: string;
 *   incomplete?: boolean;
 *   infos: unknown;
 *   label: unknown;
 *   score: unknown;
 *   warnings: unknown;
 * }} counts The values the outputs are built from.
 */
const stepOutputs = (
  ctx,
  {
    description,
    errors,
    gate,
    incomplete = false,
    infos,
    label,
    score,
    warnings,
  }
) => {
  const errorCount = Number(errors) || 0;
  const warningCount = Number(warnings) || 0;
  const infoCount = Number(infos) || 0;
  const invalidBlocking = hasInvalidBlocking(ctx);

  return {
    "error-count": String(errorCount),
    "gate-status": invalidBlocking ? "1" : gate,
    "info-count": String(infoCount),
    label: score === null ? "" : safeLabel(label),
    score: score === null ? "" : String(safeScore(score)),
    "status-context": statusContext(ctx),
    "status-description": invalidBlocking
      ? invalidBlockingMessage(ctx)
      : description,
    "status-state": statusState(ctx, { gate, incomplete, score }),
    "total-issues": String(errorCount + warningCount + infoCount),
    "warning-count": String(warningCount),
  };
};

/** @type {(ctx: ActionContext) => { body: string; outputs: StepOutputs }} */
export const renderFailure = (ctx) => ({
  body: [
    summaryMarker(ctx),
    ...blockingNotice(ctx),
    "**Docker Doctor** could not produce a scan report — check the workflow logs for the CLI output.",
    "",
    `<sub>If this looks like a bug, please <a href="https://github.com/PunGrumpy/docker-doctor/issues/new">open an issue</a>.</sub>`,
  ].join("\n"),
  outputs: stepOutputs(ctx, {
    description: "Scan could not complete",
    errors: 0,
    gate: "1",
    infos: 0,
    label: "",
    score: null,
    warnings: 0,
  }),
});

// An incomplete scan fails the check regardless of `blocking`, the same way
// renderFailure treats a scan that produced no report at all.
/** @type {(ctx: ActionContext, counts: { errors: number; incomplete: boolean; warnings: number }) => string} */
const gateStatus = (ctx, { errors, incomplete, warnings }) => {
  if (incomplete) {
    return "1";
  }

  if (ctx.blocking === "error") {
    return errors > 0 ? "1" : "0";
  }

  if (ctx.blocking === "warning") {
    return errors + warnings > 0 ? "1" : "0";
  }

  return "0";
};

/**
 * @type {(counts: {
 *   errors: number;
 *   failureCount: number;
 *   incomplete: boolean;
 *   label: unknown;
 *   score: number | null;
 *   warnings: number;
 * }) => string[]}
 */
const scoreSection = ({
  errors,
  failureCount,
  incomplete,
  label,
  score,
  warnings,
}) => {
  if (score === null) {
    return [noScoreNotice(incomplete)];
  }

  const lines = incomplete ? [incompleteNotice(failureCount), ""] : [];
  lines.push(scoreLine({ errors, label, score, warnings }));

  return lines;
};

/** @type {(counts: { errors: number; scannedFiles: number; score: number | null; warnings: number }) => string} */
const statusHeadline = ({ errors, scannedFiles, score, warnings }) => {
  if (scannedFiles === 0) {
    return "No Dockerfiles or Compose files found";
  }

  if (score === null) {
    return "No score";
  }

  return `Score: ${score}/100 · ${plural(errors, "error")} · ${plural(warnings, "warning")}`;
};

/**
 * The report in parts, so the comment and the job summary can each hold as
 * many table rows as fit without rendering a row twice.
 *
 * @typedef {{
 *   footer: string[];
 *   header: string[];
 *   results: string[];
 *   rows: string[];
 *   totals: string;
 * }} ReportParts
 */

/** @type {(parts: ReportParts, maxOverflowRows: number, unlistedNote: string) => string} */
const renderFull = (parts, maxOverflowRows, unlistedNote) =>
  [
    ...parts.header,
    ...(parts.rows.length > 0
      ? [...buildTable(parts.rows, maxOverflowRows, unlistedNote), ""]
      : []),
    ...parts.results,
    ...parts.footer,
  ].join("\n");

// For a report that is too long even without the collapsed table, which
// takes enormous file paths.
/** @type {(parts: ReportParts, note: string) => string} */
const renderTotals = (parts, note) =>
  [...parts.header, parts.totals, "", note, ...parts.footer].join("\n");

const SUMMARY_NOTE = "GitHub limits the size of a job summary.";

/** @type {(rows: string[], room: number) => number} */
const countRowsThatFit = (rows, room) => {
  let used = 0;

  const firstOver = rows.findIndex((row) => {
    used += Buffer.byteLength(row) + 1;

    return used > room;
  });

  return firstOver === -1 ? rows.length : firstOver;
};

/** @type {(parts: ReportParts) => { body: string; listedFiles: number }} */
const renderSummary = (parts) => {
  const { rows } = parts;
  const full = renderFull(parts, rows.length, SUMMARY_NOTE);

  if (Buffer.byteLength(full) <= MAX_SUMMARY_BYTES) {
    return { body: full, listedFiles: rows.length };
  }

  const room =
    MAX_SUMMARY_BYTES - Buffer.byteLength(renderFull(parts, 0, SUMMARY_NOTE));

  if (room < 0) {
    return {
      body: renderTotals(
        parts,
        `The full report is too long for a job summary. Files not listed here: ${rows.length}.`
      ),
      listedFiles: 0,
    };
  }

  const overflowRows = countRowsThatFit(rows.slice(MAX_TABLE_ROWS), room);

  return {
    body: renderFull(parts, overflowRows, SUMMARY_NOTE),
    listedFiles: Math.min(rows.length, MAX_TABLE_ROWS + overflowRows),
  };
};

/** @type {(parts: ReportParts, listedFiles: number) => string} */
const renderComment = (parts, listedFiles) => {
  const fileCount = parts.rows.length;
  const isWhole = listedFiles === fileCount;
  const partialNote = `The job summary of this workflow run lists ${listedFiles} of the ${fileCount} files.`;

  const unlistedNote = isWhole
    ? "The job summary of this workflow run has the full table."
    : partialNote;

  for (const maxOverflowRows of OVERFLOW_ROW_STEPS) {
    const body = renderFull(parts, maxOverflowRows, unlistedNote);

    if (body.length <= MAX_COMMENT_LENGTH) {
      return body;
    }
  }

  if (listedFiles === 0) {
    return renderTotals(
      parts,
      "The full report is too long for a comment and for the job summary."
    );
  }

  return renderTotals(
    parts,
    `The full report is too long for a comment. ${isWhole ? "The job summary of this workflow run has it." : partialNote}`
  );
};

/**
 * @param {ActionContext} ctx The run's context.
 * @param {Report} report The validated report.
 * @returns {{ body: string; comment: string; outputs: StepOutputs }} The job summary, the comment and the step outputs.
 */
export const renderReport = (ctx, report) => {
  /** @type {(severity: string) => number} */
  const count = (severity) =>
    report.diagnostics.filter((d) => d.severity === severity).length;

  const errors = count("error");
  const warnings = count("warning");
  const total = report.diagnostics.length;
  const score = report.score === null ? null : safeScore(report.score);
  const failureCount = report.failures.length;

  const incomplete =
    failureCount > 0 || ctx.exitStatus === SCAN_INCOMPLETE_EXIT_STATUS;

  const scannedFiles =
    report.project.dockerfiles.length + report.project.composeFiles.length;

  /** @type {string[]} */
  const results = [];

  if (scannedFiles === 0) {
    results.push(
      `**Docker Doctor** found no Dockerfiles or Compose files in ${codeSpan(ctx.scanDirectory)}.`
    );
  } else {
    results.push(
      ...scoreSection({
        errors,
        failureCount,
        incomplete,
        label: report.label,
        score,
        warnings,
      })
    );

    if (total > 0) {
      results.push("", ...findingsSection(ctx, report, errors > 0));
    }
  }

  const scoreText =
    score === null ? "**No score**" : `**Score:** ${score} / ${MAX_SCORE}`;

  /** @type {ReportParts} */
  const parts = {
    footer: ["", footer(ctx)],
    header: [summaryMarker(ctx), ...blockingNotice(ctx), INTRO, ""],
    results,
    rows: scannedFiles === 0 ? [] : buildRows(ctx, report),
    totals: `${scoreText} · ${plural(errors, "error")} · ${plural(warnings, "warning")}`,
  };

  let description = statusHeadline({ errors, scannedFiles, score, warnings });

  if (failureCount > 0) {
    description += ` · ${failureCount} unanalyzed`;
  } else if (incomplete) {
    description += " · scan incomplete";
  }

  const { body, listedFiles } = renderSummary(parts);

  return {
    body,
    comment: renderComment(parts, listedFiles),
    outputs: stepOutputs(ctx, {
      description,
      errors,
      gate: gateStatus(ctx, { errors, incomplete, warnings }),
      incomplete,
      infos: total - errors - warnings,
      label: report.label,
      score,
      warnings,
    }),
  };
};

export const main = (ctx = readContext()) => {
  const report =
    ctx.reportFile && existsSync(ctx.reportFile)
      ? readReportText(readFileSync(ctx.reportFile, "utf-8"))
      : null;

  const failure = renderFailure(ctx);

  const { body, comment, outputs } = report
    ? renderReport(ctx, report)
    : { ...failure, comment: failure.body };

  const commentFile = path.join(ctx.runnerTemp, "docker-doctor-comment.md");
  writeFileSync(commentFile, comment);

  if (ctx.githubOutput) {
    // Belt-and-suspenders on top of the allowlisting in stepOutputs: strip
    // newlines from every value regardless of source so no field can smuggle
    // in an extra GITHUB_OUTPUT key.
    const serialized = Object.entries({
      ...outputs,
      "comment-file": commentFile,
    })
      .map(([key, value]) => `${key}=${value.replaceAll(/\r?\n/gu, " ")}`)
      .join("\n");

    appendFileSync(ctx.githubOutput, `${serialized}\n`);
  }

  if (ctx.stepSummary) {
    appendFileSync(ctx.stepSummary, `${body}\n`);
  }

  if (hasInvalidBlocking(ctx)) {
    // A workflow command's message escapes `%`. stripInvisible already
    // removed the newlines that would end it.
    const annotation = invalidBlockingMessage(ctx).replaceAll("%", "%25");
    process.stdout.write(`::error::${annotation}\n`);
  }
};

// Run only when executed directly (`node render-github-action-comment.mjs`),
// so the tests can import the module without side effects. Node resolves the
// entry module through symlinks but leaves argv[1] as given, so compare real
// paths: a symlinked action path must still run the renderer.
const isEntryPoint = () =>
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(import.meta.filename);

if (isEntryPoint()) {
  main();
}
