import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";

const FILE = "compose.yaml";
const OVERRIDE = "compose.override.yaml";
const RULES = new Set(["no-plaintext-secrets", "no-privileged-service"]);

const scan = (files: Record<string, string>) =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        file,
        locate: createComposeLocator(yaml),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics.flatMap(({ line, message, rule }) => {
      const key = rule.replace("docker-doctor/", "");

      return RULES.has(key)
        ? [{ message, place: `${file}:${line} ${key}` }]
        : [];
    })
  );

const places = (files: Record<string, string>) =>
  scan(files).map(({ place }) => place);

const watching = (action: string, exec: string) => `services:
  web:
    image: ghcr.io/acme/web:1.4.2
    develop:
      watch:
        - { path: ./docs, action: sync, target: /docs }
        - path: ./src
          target: /app
          action: ${action}
          exec:
            command: ./reload.sh
            ${exec}
`;

const PRIVILEGED = ["true", '"true"', "yes", "on", `"\${ROOT:-true}"`];

describe("the exec of a develop.watch trigger", () => {
  test.each(PRIVILEGED)("privileged: %s is reported", (value) => {
    const findings = scan({
      [FILE]: watching("sync+exec", `privileged: ${value}`),
    });

    expect(findings.map(({ place }) => place)).toEqual([
      `${FILE}:12 no-privileged-service`,
    ]);
    expect(findings[0]?.message).toStartWith("Service 'web' watch exec 2 ");
  });

  test.each(["{ API_TOKEN: hunter2-x7Kq9 }", '["API_TOKEN=hunter2-x7Kq9"]'])(
    "a literal secret in %s is reported",
    (environment) => {
      const yaml = watching("sync+exec", `environment: ${environment}`);

      expect(places({ [FILE]: yaml })).toEqual([
        `${FILE}:12 no-plaintext-secrets`,
      ]);
    }
  );

  test("a setting that no exec has is not read", () => {
    expect(places({ [FILE]: watching("sync+exec", "cap_add: [ALL]") })).toEqual(
      []
    );
  });

  test.each(["sync", "rebuild", "restart", "sync+restart"])(
    "the action %s runs no command",
    (action) => {
      expect(places({ [FILE]: watching(action, "privileged: true") })).toEqual(
        []
      );
    }
  );

  test("the file of a pair that writes it reports it", () => {
    const base = `services:
  web:
    image: ghcr.io/acme/web:1.4.2
    develop:
      watch:
        - { path: ./docs, action: sync, target: /docs }
`;

    const exec = watching("sync+exec", "privileged: true");

    expect(places({ [FILE]: base, [OVERRIDE]: exec })).toEqual([
      `${OVERRIDE}:12 no-privileged-service`,
    ]);
    expect(places({ [FILE]: exec, [OVERRIDE]: base })).toEqual([
      `${FILE}:12 no-privileged-service`,
    ]);
  });
});
