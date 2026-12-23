import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeRules } from "../src/runners/compose-runner";

// The lines of the privileges that a file gives to its services.
const privilegeLines = (source: string): (number | undefined)[] =>
  runComposeRules(
    readComposeFile(source, "compose.yml").document,
    "compose.yml",
    undefined,
    undefined,
    createComposeLocator(source)
  ).flatMap(({ line, rule }) =>
    rule === "docker-doctor/no-privileged-service" ? [line] : []
  );

// `docker compose config` 2.40.3 and compose-go 2.18 print `privileged: true` and
// `cap_add: [ALL]` for each of these files.
describe("a !reset that drops nothing in Compose drops nothing here", () => {
  test.each([
    [
      "below a service with !override",
      `services:
  web: !override
    image: nginx:1.27
    privileged: !reset true
    cap_add: !reset [ALL]
`,
      [4, 5],
    ],
    [
      "below services with !override",
      `services: !override
  web:
    image: nginx:1.27
    privileged: !reset true
    cap_add: !reset [ALL]
`,
      [4, 5],
    ],
    [
      "below a document with !override",
      `!override
services:
  web:
    image: nginx:1.27
    privileged: !reset true
    cap_add: !reset [ALL]
`,
      [5, 6],
    ],
    [
      "below a service with !override in the second document",
      `services:
  web:
    image: nginx:1.27
---
services:
  web: !override
    image: nginx:1.27
    privileged: !reset true
    cap_add: !reset [ALL]
`,
      [8, 9],
    ],
    [
      "in a list with !override",
      `services:
  web:
    image: nginx:1.27
    privileged: true
    cap_add: !override
      - !reset ALL
`,
      [4, 6],
    ],
    [
      "on a key",
      `services:
  !reset web:
    image: nginx:1.27
    !reset privileged: true
    cap_add: [ALL]
`,
      [4, 5],
    ],
  ])("%s", (_name, source, lines) => {
    expect(privilegeLines(source)).toEqual(lines);
  });
});
