import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import type { ComposeSource } from "../src/runners/compose-runner";
import { runComposeFiles } from "../src/runners/compose-runner";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";

const COMPOSE = "compose.yaml";

const source = (file: string, content: string): ComposeSource => ({
  compose: readComposeFile(content, file),
  file,
  locate: createComposeLocator(content),
});

const findingsOf = (file: string, content: string): string[] =>
  (runComposeFiles([source(file, content)]).get(file) ?? []).map(
    (d) => `${d.rule.replace("docker-doctor/", "")}:${d.line ?? "-"}`
  );

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

// The fingerprint of the no-privileged-service finding on db, with db and its
// neighbours written in the second document in the given order.
const dbFingerprint = (services: string[]): string | undefined => {
  const content = lines(
    "services:",
    "  app:",
    "    image: nginx:1.27",
    "---",
    "services:",
    ...services
  );

  const diagnostics = runComposeFiles([source(COMPOSE, content)]).get(COMPOSE);

  const fingerprinted = fingerprintDiagnostics(diagnostics ?? [], {
    [COMPOSE]: content,
  });

  return fingerprinted.find(
    (d) =>
      d.rule === "docker-doctor/no-privileged-service" &&
      d.message.includes("db")
  )?.fingerprint;
};

describe("a Compose file with several YAML documents", () => {
  test("merges each document over the ones before it", () => {
    const content = lines(
      "services:",
      "  app:",
      "    image: nginx:1.26",
      "    ports:",
      '      - "80:80"',
      "---",
      "services:",
      "  app:",
      "    image: nginx:1.27",
      "    ports:",
      '      - "443:443"',
      "  db:",
      "    image: postgres:17"
    );

    expect(readComposeFile(content, COMPOSE).document).toEqual({
      services: {
        app: { image: "nginx:1.27", ports: ["80:80", "443:443"] },
        db: { image: "postgres:17" },
      },
    });
  });

  test("a !reset in a later document removes what an earlier one set", () => {
    const content = lines(
      "services:",
      "  app:",
      "    image: nginx:1.27",
      "    restart: always",
      "---",
      "services:",
      "  app:",
      "    restart: !reset null"
    );

    const { document, replacedPaths } = readComposeFile(content, COMPOSE);

    expect(document).toEqual({ services: { app: { image: "nginx:1.27" } } });
    expect(replacedPaths).toEqual([["services", "app", "restart"]]);
  });

  test("a YAML error in a later document names its own line", () => {
    const content = lines(
      "services:",
      "  app:",
      "    image: nginx:1.27",
      "---",
      "services: [",
      "  db"
    );

    expect(() => readComposeFile(content, COMPOSE)).toThrow(ParseError);
    expect(() => readComposeFile(content, COMPOSE)).toThrow(/line 7/u);
  });

  test("a path resolves where the document that sets its value writes it", () => {
    const content = lines(
      "services:",
      "  app:",
      "    image: nginx:1.26",
      "    ports:",
      '      - "80:80"',
      '      - "8080:8080"',
      "---",
      "services:",
      "  app:",
      "    image: nginx:1.27",
      "    ports:",
      '      - "80:80"',
      '      - "443:443"',
      "  db:",
      "    image: postgres:17"
    );

    const locate = createComposeLocator(content);

    expect(locate(["services", "db", "image"])).toBe(15);
    expect(locate(["services", "app", "image"])).toBe(10);
    // The merged ports are 80:80 and 8080:8080 from the first document, then
    // 443:443. The second 80:80 equals an earlier item and is not added.
    expect(locate(["services", "app", "ports", 0])).toBe(5);
    expect(locate(["services", "app", "ports", 1])).toBe(6);
    expect(locate(["services", "app", "ports", 2])).toBe(13);
    expect(locate(["services", "app", "ports", 3])).toBeUndefined();
  });

  test("a later document that replaces a value hides the earlier one's lines", () => {
    const content = lines(
      "services:",
      "  app:",
      "    image: nginx:1.27",
      "    cap_add:",
      "      - NET_ADMIN",
      "---",
      "services:",
      "  app:",
      "    cap_add: !override",
      "      - SYS_ADMIN"
    );

    const locate = createComposeLocator(content);

    expect(readComposeFile(content, COMPOSE).document).toMatchObject({
      services: { app: { cap_add: ["SYS_ADMIN"] } },
    });
    expect(locate(["services", "app", "cap_add", 0])).toBe(10);
  });

  test("a key a later document merges in with << points at that merge key", () => {
    const content = lines(
      "services:",
      "  app:",
      "    image: nginx:1.27",
      "---",
      "x-risky: &risky",
      "  privileged: true",
      "services:",
      "  app:",
      "    <<: *risky"
    );

    expect(readComposeFile(content, COMPOSE).document).toMatchObject({
      services: { app: { image: "nginx:1.27", privileged: true } },
    });
    expect(
      createComposeLocator(content)(["services", "app", "privileged"])
    ).toBe(9);
  });

  test("the scan reports each finding at its own document's line", () => {
    const content = lines(
      "services:",
      "  app:",
      "    image: nginx:1.27",
      "---",
      "services:",
      "  app:",
      "    privileged: true",
      "    restart: unless-stopped",
      "    mem_limit: 256m",
      "  db:",
      "    image: postgres:17",
      "    restart: unless-stopped",
      "    mem_limit: 512m"
    );

    expect(findingsOf(COMPOSE, content)).toEqual(["no-privileged-service:7"]);
  });

  test("an override file's later document resets a base setting at its tag", () => {
    const base = lines(
      "services:",
      "  web:",
      "    image: nginx:1.27",
      "    restart: unless-stopped",
      "    mem_limit: 256m"
    );

    const override = lines(
      "services:",
      "  web:",
      "    environment:",
      "      LOG_LEVEL: debug",
      "---",
      "services:",
      "  web:",
      "    restart: !reset null"
    );

    const results = runComposeFiles([
      source(COMPOSE, base),
      source("compose.override.yaml", override),
    ]);

    expect(results.get(COMPOSE)?.map((d) => d.rule)).toEqual([]);
    expect(
      results.get("compose.override.yaml")?.map((d) => `${d.rule}:${d.line}`)
    ).toEqual(["docker-doctor/require-restart-policy:8"]);
  });

  test("a finding in a later document keeps its fingerprint when its neighbours move", () => {
    const db = ["  db:", "    image: postgres:17", "    privileged: true"];
    const cache = ["  cache:", "    image: redis:7", "    privileged: true"];

    expect(dbFingerprint([...db, ...cache])).toBeDefined();
    expect(dbFingerprint([...db, ...cache])).toBe(
      dbFingerprint([...cache, ...db])
    );
  });
});
