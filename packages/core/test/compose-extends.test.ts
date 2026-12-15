import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeFiles } from "../src/runners/compose-runner";

const FILE = "compose.yaml";

const scan = (yaml: string) =>
  runComposeFiles([
    {
      compose: readComposeFile(yaml, FILE),
      file: FILE,
      locate: createComposeLocator(yaml),
    },
  ]).get(FILE) ?? [];

const SERVICE_NAME = /'(?<name>[^']+)'/u;

// Each finding as the line it points at and the service it names.
const findings = (yaml: string, rule: string) =>
  scan(yaml)
    .filter((diagnostic) => diagnostic.rule === `docker-doctor/${rule}`)
    .map(({ line, message }) => ({
      line,
      service: SERVICE_NAME.exec(message)?.groups?.name,
    }));

const servicesIn = (yaml: string, rule: string) =>
  findings(yaml, rule).map(({ service }) => service);

describe("services that extend another service in the same file", () => {
  test("inherit the restart policy and limits of the service they extend", () => {
    const yaml = `
services:
  base:
    image: nginx:1.27
    restart: always
    deploy:
      resources:
        limits:
          memory: 256m
  web:
    image: nginx:1.27
    extends: base
  worker:
    image: nginx:1.27
    extends:
      service: base
`;

    expect(servicesIn(yaml, "require-restart-policy")).toEqual([]);
    expect(servicesIn(yaml, "require-resource-limits")).toEqual([]);
  });

  test("inherit through a chain of services", () => {
    const yaml = `
services:
  root:
    restart: always
  middle:
    extends: root
    mem_limit: 256m
  leaf:
    image: nginx:1.27
    extends: middle
`;

    expect(servicesIn(yaml, "require-resource-limits")).toEqual(["root"]);
    expect(servicesIn(yaml, "require-restart-policy")).toEqual([]);
  });

  test("report an inherited setting at the line of the service that writes it", () => {
    const yaml = `services:
  base:
    image: nginx:1.27
    privileged: true
  web:
    extends: base
    image: nginx:1.27
`;

    expect(findings(yaml, "no-privileged-service")).toEqual([
      { line: 4, service: "base" },
      { line: 4, service: "web" },
    ]);
  });

  test("report an inherited sequence item at the parent's line", () => {
    const yaml = `services:
  base:
    image: nginx:1.27
    cap_add: [ALL]
  web:
    extends: base
    image: nginx:1.27
`;

    expect(findings(yaml, "no-privileged-service")).toEqual([
      { line: 4, service: "base" },
      { line: 4, service: "web" },
    ]);
  });

  test("report a setting the child writes at the child's line", () => {
    const yaml = `services:
  base:
    image: nginx:1.27
    privileged: false
  web:
    extends: base
    image: nginx:1.27
    privileged: true
`;

    expect(findings(yaml, "no-privileged-service")).toEqual([
      { line: 8, service: "web" },
    ]);
  });

  test("let the child's own value win over the inherited one", () => {
    const yaml = `
services:
  base:
    image: nginx:1.27
    privileged: true
  web:
    extends: base
    privileged: false
`;

    expect(servicesIn(yaml, "no-privileged-service")).toEqual(["base"]);
  });

  test("leave a cycle unresolved without hanging", () => {
    const yaml = `
services:
  a:
    image: nginx:1.27
    extends: b
  b:
    image: nginx:1.27
    extends: a
    restart: always
`;

    expect(servicesIn(yaml, "require-restart-policy")).toEqual(["a"]);
  });

  test("leave a service that extends another file as written", () => {
    const yaml = `
services:
  web:
    image: nginx:1.27
    extends:
      file: common.yaml
      service: base
`;

    expect(servicesIn(yaml, "require-restart-policy")).toEqual(["web"]);
    expect(servicesIn(yaml, "require-resource-limits")).toEqual(["web"]);
  });

  test("leave a service that extends a missing service as written", () => {
    const yaml = `
services:
  web:
    image: nginx:1.27
    extends: nowhere
`;

    expect(servicesIn(yaml, "require-restart-policy")).toEqual(["web"]);
  });
});
