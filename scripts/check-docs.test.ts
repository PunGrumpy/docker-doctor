import { afterAll, describe, expect, test } from "bun:test";

import { checkDoc } from "./check-docs";
import { removeProjects } from "./cli-facts";
import type { DocsEdit } from "./docs-edits";
import { HONEST_EDITS, WRONG_EDITS } from "./docs-edits";
import type { Doc } from "./docs-text";
import { readDocs } from "./docs-text";

// A scan starts the CLI, on a machine that may be busy.
const TIMEOUT_MS = 30_000;

const docs = readDocs();

afterAll(removeProjects);

test.each(docs.map((doc) => [doc.file, doc] as const))(
  "%s says what the code says",
  async (_file, doc) => {
    expect(await checkDoc(doc, docs)).toEqual([]);
  },
  TIMEOUT_MS
);

/**
 * The page after the edit. An edit is tried in place while the page still has
 * the text it replaces, and always on its own, so rewording a page neither
 * breaks a case nor empties it.
 */
const editedPages = ({
  file,
  now,
  page,
  standalone = now,
  was,
}: DocsEdit): Doc[] => {
  const text = docs.find((doc) => doc.file === file)?.text ?? "";
  const alone = { file, text: page ?? `${text}\n\n${standalone}\n` };

  return was !== undefined && text.includes(was)
    ? [{ file, text: text.replace(was, () => now) }, alone]
    : [alone];
};

/** The problems of each page after the edit, on it or on a page that links to it. */
const problemsAfter = async (edit: DocsEdit): Promise<string[][]> =>
  await Promise.all(
    editedPages(edit).map(async (changed) => {
      const edited = docs.map((doc) =>
        doc.file === changed.file ? changed : doc
      );

      const problems = await Promise.all(
        edited.map(async (doc) => await checkDoc(doc, edited))
      );

      return problems.flat();
    })
  );

describe("an honest edit", () => {
  test.each(HONEST_EDITS.map((edit) => [edit.name, edit] as const))(
    "stays green: %s",
    async (_name, edit) => {
      const problems = await problemsAfter(edit);

      expect(problems.flat()).toEqual([]);
    },
    TIMEOUT_MS
  );
});

describe("a wrong fact", () => {
  test.each(WRONG_EDITS.map((edit) => [edit.name, edit] as const))(
    "turns red: %s",
    async (_name, { problem, ...edit }) => {
      for (const problems of await problemsAfter(edit)) {
        expect(problems.join("\n")).toContain(problem);
      }
    },
    TIMEOUT_MS
  );
});
