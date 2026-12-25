import { describe, expect, test } from "bun:test";

import { overlayCompose } from "../src/parsers/compose-overlay";
import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { composeField } from "../src/parsers/compose-value";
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

const BASE = `services:
  web:
    image: nginx:1.27
    privileged: true
    cap_add: [CHOWN]
`;

// `docker compose config` 2.40.3 and compose-go 2.18 print the settings expected
// here, for a second document and for an override file.
describe("a tag and a merge key", () => {
  test.each([
    [
      "a tag below a merge key at the top leaves what the base sets",
      `<<:
  services:
    web: { privileged: !reset false, cap_add: !override [ALL] }
`,
      { cap_add: ["CHOWN", "ALL"], image: "nginx:1.27", privileged: true },
    ],
    [
      "so does one in an anchored block",
      `x-base: &base
  services:
    web: { privileged: !reset false, cap_add: !override [ALL] }
<<: *base
`,
      { cap_add: ["CHOWN", "ALL"], image: "nginx:1.27", privileged: true },
    ],
    [
      "and one on the merge key itself",
      `<<: !reset
  services:
    web: { cap_add: [ALL] }
`,
      { cap_add: ["CHOWN"], image: "nginx:1.27", privileged: true },
    ],
    [
      "!override on the merge key of a service replaces the service",
      `services:
  web:
    <<: !override { cap_add: [KILL] }
    image: nginx:1.27
`,
      { cap_add: ["KILL"], image: "nginx:1.27" },
    ],
    [
      "!reset on the merge key of a service drops the merged mapping too",
      `services:
  web:
    <<: !reset { cap_add: [KILL] }
    image: nginx:1.27
`,
      { image: "nginx:1.27" },
    ],
  ])("%s", (_name, second, web) => {
    const pair = overlayCompose(
      readComposeFile(BASE, "compose.yml"),
      readComposeFile(second, "compose.override.yml")
    );

    const { document } = readComposeFile(
      `${BASE}---\n${second}`,
      "compose.yml"
    );

    expect(composeField(pair, "services")).toEqual({ web });
    expect(composeField(document, "services")).toEqual({ web });
  });

  test("a setting that such a tag leaves keeps its line", () => {
    const source = `${BASE}---
<<:
  services:
    web: { privileged: !reset false }
`;

    expect(privilegeLines(source)).toEqual([4]);
  });
});
