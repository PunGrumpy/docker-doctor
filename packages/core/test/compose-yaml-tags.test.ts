import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { runComposeRules } from "../src/runners/compose-runner";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";

const FILE = "compose.yaml";

const scan = (yaml: string) =>
  fingerprintDiagnostics(
    runComposeRules(
      parseCompose(yaml, FILE),
      FILE,
      undefined,
      undefined,
      createComposeLocator(yaml)
    ),
    { [FILE]: yaml }
  );

const verdictOf = (setting: string) =>
  scan(`services:\n  web:\n    ${setting}\n`).map(
    ({ line, message, rule }) => ({
      line,
      message,
      rule,
    })
  );

// The yaml package builds pairs, a set or bytes for these tags. go-yaml
// builds the plain value, and `docker compose config` 2.40.3 prints the same
// service with and without the tag.
describe("a YAML tag that Compose reads past", () => {
  test.each([
    ["cap_add: !!omap [ALL]", "cap_add: [ALL]"],
    ["cap_add: !!pairs [ALL]", "cap_add: [ALL]"],
    [
      "volumes: !!omap ['/var/run/docker.sock:/var/run/docker.sock']",
      "volumes: ['/var/run/docker.sock:/var/run/docker.sock']",
    ],
    [
      "volumes: !!pairs [{type: bind, source: /, target: /host}]",
      "volumes: [{type: bind, source: /, target: /host}]",
    ],
    [
      "environment: !!omap [TOKEN=fakevalue1]",
      "environment: [TOKEN=fakevalue1]",
    ],
    [
      "deploy: !!set {resources: {limits: {cpus: '1', memory: 1g}}}",
      "deploy: {resources: {limits: {cpus: '1', memory: 1g}}}",
    ],
    ["image: !!binary bmdpbng6bGF0ZXN0", "image: nginx:latest"],
    ["privileged: !!binary dHJ1ZQ==", "privileged: 'true'"],
    ["privileged: !!binary |\n      dHJ1\n      ZQ==", "privileged: 'true'"],
    ["!!binary cHJpdmlsZWdlZA==: true", "privileged: true"],
    ["<<: !!set {privileged: true}", "<<: {privileged: true}"],
    ["<<: !!omap [{privileged: true}]", "<<: [{privileged: true}]"],
  ])("leaves %s judged as %s", (tagged, plain) => {
    expect(verdictOf(tagged)).toEqual(verdictOf(plain));
  });

  test("is read past under YAML 1.1 too", () => {
    const yaml =
      "%YAML 1.1\n---\nservices:\n  web:\n    cap_add: !!omap [ALL]\n";

    expect(scan(yaml).map(({ rule }) => rule)).toContain(
      "docker-doctor/no-privileged-service"
    );
  });
});

test("a !!binary text is read as UTF-8", () => {
  expect(parseCompose("x-name: !!binary w6k=\n", FILE)).toEqual({
    "x-name": "é",
  });
});

// go-yaml compares the keys as they are written, and the last pair of a name
// sets it.
const BINARY_KEY = "!!binary cHJpdmlsZWdlZA==";

const privilegedLines = (...settings: string[]): (number | undefined)[] =>
  scan(
    ["services:", "  web:", ...settings.map((line) => `    ${line}`), ""].join(
      "\n"
    )
  )
    .filter(({ rule }) => rule === "docker-doctor/no-privileged-service")
    .map(({ line }) => line);

describe("a !!binary key beside a plain key of the same name", () => {
  test("sets the key again", () => {
    expect(privilegedLines("privileged: false", `${BINARY_KEY}: true`)).toEqual(
      [4]
    );
  });

  test("is set again by a plain key below it", () => {
    expect(privilegedLines(`${BINARY_KEY}: true`, "privileged: false")).toEqual(
      []
    );
  });

  test("repeats a key that is written the same", () => {
    expect(() =>
      privilegedLines(
        `${BINARY_KEY}: true`,
        `!!binary "cHJpdmlsZWdlZA==": false`
      )
    ).toThrow("Map keys must be unique at line 4, column 14");
  });
});

test.each([
  "'@@@@'",
  "YWI",
  "'YWI_'",
  "'YW I='",
  "w6k=w6k=",
  "'YWI=\\n'",
  "'A==='",
])("a !!binary value of %s is refused", (value) => {
  expect(() => parseCompose(`x-name: !!binary ${value}\n`, FILE)).toThrow(
    "!!binary value contains invalid base64 data"
  );
});

test("every finding in a tagged list gets a fingerprint of its own", () => {
  const yaml = `services:\n  web:\n    volumes: !!omap\n      - /etc:/a\n      - /root:/b\n`;

  const fingerprints = scan(yaml)
    .filter(({ rule }) => rule === "docker-doctor/no-broad-bind-mount")
    .map(({ fingerprint, line }) => ({ fingerprint, line }));

  expect(fingerprints.map(({ line }) => line)).toEqual([4, 5]);

  expect(new Set(fingerprints.map(({ fingerprint }) => fingerprint)).size).toBe(
    2
  );
});
