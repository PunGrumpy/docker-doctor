import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");

const SERVICES = "services:\n  web:\n    image: nginx:1.27.0\n";

const nestedLists = (depth: number): string =>
  `${SERVICES}x-deep: ${"[".repeat(depth)}${"]".repeat(depth)}\n`;

const scan = (files: Record<string, string>): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-deep-compose-"));

  try {
    for (const [file, text] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, file), text);
    }

    // Node.js has a smaller stack than Bun, so only Node.js can show an overflow.
    return Bun.spawnSync(["node", CLI, root, "--json"]).stdout.toString();
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

test("a base file and its override that nest 240 levels deep are read", () => {
  const report = scan({
    "compose.override.yaml": nestedLists(240),
    "compose.yaml": nestedLists(240),
  });

  expect(JSON.parse(report)).toMatchObject({ analyzedFiles: 2, failures: [] });
});

test.each([900, 4000])(
  "a Compose file that nests %d levels deep is refused with its line",
  (depth) => {
    const report = scan({ "compose.yaml": nestedLists(depth) });

    expect(JSON.parse(report)).toMatchObject({ failures: [{}] });
    expect(report).toContain("Values nest more than 250 levels deep at line 4");
  }
);

test("aliases that nest too deep leave the rest of the scan alone", () => {
  const chain = Array.from({ length: 8 }, (_, at) => {
    const value = at === 0 ? "1" : `*a${at - 1}`;

    return `x-${at}: &a${at} ${"{a: ".repeat(200)}${value}${"}".repeat(200)}\n`;
  }).join("");

  const report = scan({
    Dockerfile: "FROM alpine:3.21\nUSER root\n",
    "compose.yaml": `${chain}${SERVICES}    deploy: *a7\n  b:\n    extends: web\n    deploy: *a7\n`,
  });

  expect(JSON.parse(report)).toMatchObject({
    analyzedFiles: 1,
    failures: [{ file: "compose.yaml" }],
  });
  expect(report).toContain("once their aliases are applied at line 2");
});
