/// <reference types="bun" />

import { expect, test } from "bun:test";

import { renderToStaticMarkup } from "react-dom/server";

import {
  Code,
  Table,
  TableCell,
  TableHeaderCell,
} from "../components/mdx/elements";

const getBoxTag = (html: string): string => html.slice(0, html.indexOf(">"));

test("a docs table can be reached and named before the page hydrates", () => {
  const html = renderToStaticMarkup(
    <Table>
      <thead>
        <tr>
          <TableHeaderCell>
            <Code>FROM</Code> image
          </TableHeaderCell>
          <TableHeaderCell />
          <TableHeaderCell>Size</TableHeaderCell>
        </tr>
      </thead>
      <tbody>
        <tr>
          <TableCell>node</TableCell>
          <TableCell>slim</TableCell>
          <TableCell>200 MB</TableCell>
        </tr>
      </tbody>
    </Table>
  );

  const box = getBoxTag(html);

  expect(box).toContain('tabindex="0"');
  expect(box).toContain('role="group"');
  expect(box).toContain('aria-label="Table: FROM image, Size"');
  expect(box).toContain("focus-visible:outline-2");
});
