import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import { checkDocs } from "./check-docs";
import { removeProjects, SCAN_EXIT_CODES } from "./cli-facts";
import type { DocsEdit, PageEdit } from "./docs-edits";
import { HONEST_EDITS, SMALL_DOCS, WRONG_EDITS } from "./docs-edits";
import { parseDoc } from "./docs-links";
import { readDocs, ROOT } from "./docs-text";

afterAll(removeProjects);

test("the docs say what the code says", async () => {
  expect(await checkDocs(readDocs())).toEqual([]);
});

const applyEdit = (
  old: string,
  { isWholePage, now, was }: PageEdit
): string => {
  if (was === undefined) {
    return `${isWholePage === true ? "" : old}\n\n${now}\n`;
  }

  if (!old.includes(was)) {
    throw new Error(`the page has no text ${JSON.stringify(was)}`);
  }

  return old.replace(was, () => now);
};

/** The problems that an edit adds to the small docs. */
const problemsAfter = async ({
  others = [],
  ...edit
}: DocsEdit): Promise<string[]> => {
  const pages = new Map(SMALL_DOCS.map((doc) => [doc.file, doc]));

  for (const change of [edit, ...others]) {
    const { file } = change;
    const text = applyEdit(pages.get(file)?.text ?? "", change);
    pages.set(file, { file, text });
  }

  const before = new Set(await checkDocs(SMALL_DOCS));
  const after = await checkDocs([...pages.values()]);

  return after.filter((problem) => !before.has(problem));
};

describe("an honest edit", () => {
  test.each(HONEST_EDITS.map((edit) => [edit.name, edit] as const))(
    "stays green: %s",
    async (_name, edit) => {
      expect(await problemsAfter(edit)).toEqual([]);
    }
  );
});

describe("a wrong fact", () => {
  test.each(WRONG_EDITS.map((edit) => [edit.name, edit] as const))(
    "turns red: %s",
    async (_name, { problem, ...edit }) => {
      const problems = await problemsAfter(edit);

      expect(problems.join("\n")).toContain(problem);
    }
  );

  test("is reported at its own line", async () => {
    const text = [
      "```bash",
      "docker-doctor .",
      "docker-doctor . \\",
      "  --strict",
      "cat docker-doctor/no-rule",
      "docker-doctor rules explain docker-doctor/no-rule",
      "```",
      "",
      "| Input | Default |",
      "| --- | --- |",
      "| `version` | `latest` |",
      "| `comment` | `false` |",
      "",
      "```yaml",
      "# yaml-language-server: $schema=https://docker-doctor.vercel.app/schema.json",
      "rules:",
      '  "docker-doctor/no-root-user": fatal',
      "```",
      "",
      "One line,",
      "and [a link](#100%) on the next.",
    ].join("\n");

    const guide = "apps/web/content/docs/guides/github-actions.mdx";
    const edited = SMALL_DOCS.filter(({ file }) => file !== guide);
    const problems = await checkDocs([...edited, { file: guide, text }]);

    const own = problems
      .filter((problem) => problem.startsWith(`${guide}:`))
      .map((problem) => problem.slice(guide.length + 1).split(":", 1)[0]);

    // Line 11 is reported once for each input the table leaves out, and
    // action.yml may gain inputs.
    expect([...new Set(own)].toSorted()).toEqual([
      "11",
      "12",
      "17",
      "21",
      "3",
      "6",
    ]);
  });
});

test("more than one scan gives the exit code of an incomplete one", () => {
  expect(SCAN_EXIT_CODES.filter((code) => code === 2).length).toBeGreaterThan(
    1
  );
});

test("a page can hold a megabyte of comments in one line", () => {
  // The code runs in a process of its own, because a test cannot stop a loop.
  const { exitCode, stdout } = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { splitDoc } from ${JSON.stringify(path.join(ROOT, "scripts/docs-text.ts"))};
const comments = "{/* */}".repeat(150_000);
const { blocks } = splitDoc(\`before\${comments}\\\`{/*\\\`\${comments}after\`);
console.log(blocks[0].text);`,
    ],
    { cwd: ROOT, timeout: 20_000 }
  );

  expect({ exitCode, text: stdout.toString().trim() }).toEqual({
    exitCode: 0,
    text: "before`{/*`after",
  });
}, 30_000);

const anchorOf = (heading: string): string | undefined => {
  const doc = { file: "page.mdx", text: `## ${heading}` };

  return [...parseDoc(doc).anchors].at(-1);
};

test("the anchor of a heading is the one of the site", () => {
  // The first part holds what github-slugger gives in Fumadocs. The site does
  // not build a page with a heading of the second part.
  expect(
    [
      "A <b>bold <i>word</i></b>",
      'A <Badge type="new">badge</Badge>',
      "Break<br/>here",
      "Use `<rule>` and `_a_b_`",
      "_One_ and __two__ of snake_case",
      "![A logo](/logo.png) Logo",
      "Tom &amp; Jerry",

      "A <scr<b>ipt> tag",
      "<<b>>nested",
      "</b> closed, <b>open",
      "Less <than",
    ].map(anchorOf)
  ).toEqual([
    "a-bold-word",
    "a-badge",
    "breakhere",
    "use-rule-and-_a_b_",
    "one-and-two-of-snake_case",
    "-logo",
    "tom--jerry",

    "a-script-tag",
    "nested",
    "-closed-open",
    "less-than",
  ]);
});

test("a link reads neither a folder nor a file outside the repository", async () => {
  const folder = mkdtempSync(path.join(ROOT, "node_modules/docs-"));
  const link = `node_modules/${path.basename(folder)}`;

  try {
    mkdirSync(path.join(folder, "folder.md"));
    symlinkSync(path.dirname(ROOT), path.join(folder, "outside"));

    const problems = await problemsAfter({
      file: "README.md",
      name: "links",
      now: `[a folder](${link}/folder.md#a) and [outside](${link}/outside#a)`,
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toEndWith("/outside#a leads out of the repository");
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});
