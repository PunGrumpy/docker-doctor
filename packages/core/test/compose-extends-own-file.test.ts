import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseDotEnv,
  readComposeFile,
  runComposeFiles,
} from "../src/index";

const DIR = "deploy/app";
const FILE = `${DIR}/compose.yaml`;

const scan = (files: Record<string, string>, dotenv = "") =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        dotenv: parseDotEnv(dotenv),
        file,
        locate: createComposeLocator(yaml),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics.map(
      ({ line, rule }) =>
        `${file}:${line} ${rule.replace("docker-doctor/", "")}`
    )
  );

const project = (parent: string) => `services:
  app:
    extends: ${parent}
    ports: ["11434:11434"]
  base:
    image: ollama/ollama:0.12.3
    restart: always
    mem_limit: 1g
`;

const SAME_FILE = scan({ [FILE]: project("base") });

const OWN_NAMES = [
  "compose.yaml",
  "./compose.yaml",
  ".//./compose.yaml",
  "../app/compose.yaml",
  "../../deploy/app/compose.yaml",
  `"\${FILE:-compose.yaml}"`,
  `"\${BASE_FILE}"`,
  "null",
];

const OTHER_NAMES = [
  "common.yaml",
  "../compose.yaml",
  "app/compose.yaml",
  "compose.yml",
  `"\${FILE}"`,
  `"\${FILE:-common.yaml}"`,
];

describe("extends with a file", () => {
  test("a service of the same file is reported at its port", () => {
    expect(SAME_FILE).toEqual([`${FILE}:4 no-exposed-unauthenticated-service`]);
  });

  test.each(OWN_NAMES)("%s is the file itself", (name) => {
    const yaml = project(`{ file: ${name}, service: base }`);

    expect(scan({ [FILE]: yaml }, "BASE_FILE=compose.yaml")).toEqual(SAME_FILE);
  });

  test.each(OTHER_NAMES)("%s is a file the scan does not follow", (name) => {
    const yaml = project(`{ file: ${name}, service: base }`);

    expect(scan({ [FILE]: yaml })).not.toContain(SAME_FILE[0] ?? "");
  });

  test("an override that extends itself reads as one file too", () => {
    const base = `services:
  db:
    image: postgres:17.2
    restart: always
    mem_limit: 1g
`;

    const override = `${DIR}/compose.override.yaml`;

    const files = (parent: string) => ({
      [FILE]: base,
      [override]: project(parent),
    });

    expect(
      scan(files("{ file: compose.override.yaml, service: base }"))
    ).toEqual(scan(files("base")));
  });
});
