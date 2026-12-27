import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import { checkDocs } from "./check-docs";
import { removeProjects, SCAN_EXIT_CODES } from "./cli-facts";
import type { DocsEdit } from "./docs-edits";
import { HONEST_EDITS, WRONG_EDITS } from "./docs-edits";
import { parseDoc } from "./docs-links";
import { readDocs, ROOT } from "./docs-text";

const docs = readDocs();

afterAll(removeProjects);

test("the docs say what the code says", async () => {
  expect(await checkDocs(docs)).toEqual([]);
});

/** The problems of a copy of the docs that has the edit. */
const problemsAfter = async ({
  file,
  isWholePage = false,
  now,
  was,
}: DocsEdit): Promise<string[]> => {
  const old = docs.find((doc) => doc.file === file)?.text ?? "";

  // A page can lose the text that an edit replaces. The edit then goes to its end.
  const isReplaced = was !== undefined && old.includes(was);
  const kept = isWholePage ? "" : old;
  const text = isReplaced ? old.replace(was, () => now) : `${kept}\n\n${now}\n`;

  return await checkDocs([
    ...docs.filter((doc) => doc.file !== file),
    { file, text },
  ]);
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
    const page = "apps/web/content/docs/reference/cli.mdx";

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
    const edited = docs.filter(({ file }) => file !== page && file !== guide);
    const problems = await checkDocs([...edited, { file: guide, text }]);

    const own = problems
      .filter((problem) => problem.startsWith(`${guide}:`))
      .map((problem) => problem.slice(guide.length + 1).split(":", 1)[0]);

    expect(own.toSorted()).toEqual([
      "11",
      "11",
      "11",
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
