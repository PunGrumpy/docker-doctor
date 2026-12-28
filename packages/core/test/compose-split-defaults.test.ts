import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  parseDotEnv,
  runComposeFiles,
} from "../src/index";
import { fillSplitDefaults } from "../src/parsers/compose-host-variables";
import { leastCpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

const FILE = "compose.yaml";

const rulesOf = (setting: string, entry: string): string[] => {
  const content = `services:
  llm:
    image: ollama/ollama:0.12.3
    ${setting}: [${JSON.stringify(entry)}]
`;

  const [findings = []] = runComposeFiles([
    {
      compose: readComposeFile(content, FILE),
      file: FILE,
      locate: createComposeLocator(content),
    },
  ]).values();

  return findings.map(({ rule }) => rule.replace("docker-doctor/", ""));
};

describe("a default that holds more than one part of an entry", () => {
  const EXPOSED = "no-exposed-unauthenticated-service";

  test.each([
    `\${PORT:-127.0.0.1:11434:11434}`,
    `\${PORT:-127.0.0.1:11434}:11434`,
    `\${PORT-127.0.0.1:11434}:11434`,
    `\${A:-\${B:-127.0.0.1:11434}}:11434`,
  ])("the port %s is on loopback", (port) => {
    expect(rulesOf("ports", port)).not.toContain(EXPOSED);
  });

  test.each([
    `\${PORT:-11434:11434}`,
    `\${PORT:-0.0.0.0:11434}:11434`,
    `\${PORT:-11434}:11434`,
  ])("the port %s is on every address", (port) => {
    expect(rulesOf("ports", port)).toContain(EXPOSED);
  });

  test.each([
    [
      `\${SOCK:-/var/run/docker.sock:/var/run/docker.sock}`,
      "no-docker-socket-mount",
    ],
    [`\${SOCK-/var/run/docker.sock:/x.sock}:ro`, "no-docker-socket-mount"],
    [`\${ROOT:-/:/host:ro}`, "no-broad-bind-mount"],
  ])("the volume %s mounts a path of the host", (volume, rule) => {
    expect(rulesOf("volumes", volume)).toContain(rule);
  });

  test("a default that is a Windows path stays one part", () => {
    expect(rulesOf("volumes", `\${ROOT:-C:\\}:/host`)).toContain(
      "no-broad-bind-mount"
    );
    expect(rulesOf("volumes", `C\${A:-:\${B-\\}}:/host`)).toContain(
      "no-broad-bind-mount"
    );
  });

  test.each([
    ["ports", `\${PWD:-127.0.0.1:8080}:11434`, EXPOSED],
    ["volumes", `\${HOME:-/x:y}:/h`, "no-broad-bind-mount"],
    ["volumes", `\${HOME-/x:y}:/h`, "no-broad-bind-mount"],
    ["volumes", `\${HOME:-/root}:/h`, "no-broad-bind-mount"],
    ["volumes", `\${A:-\${HOME:-/x:y}:/h}`, "no-broad-bind-mount"],
    ["volumes", "~:/h", "no-broad-bind-mount"],
  ])(
    "a default of a set variable never counts, in %s: %s",
    (key, entry, rule) => {
      expect(rulesOf(key, entry)).toContain(rule);
    }
  );

  // The value of the variable can hold a colon as well.
  test.each([
    `\${B:-\${A:+x}0.0.0.0:8080:80}`,
    `0.0.0.0\${B:-:8080}\${A:+:80}`,
    `\${B:-127.0.0.1:8080}\${A}:80`,
    `\${B:-127.0.0.1:8080}:\${A:?set it}`,
  ])("the port %s may be on every address", (port) => {
    expect(rulesOf("ports", port)).toContain(EXPOSED);
  });
});

const SOCKET = "no-docker-socket-mount";

const service = (volume: string): string => `services:
  app:
    image: acme/app:1.4.2
    volumes: [${JSON.stringify(volume)}]
`;

const rulesOfProject = (files: Record<string, string>, env = ""): string[] => {
  const dotenv = parseDotEnv(env);

  const reports = runComposeFiles(
    Object.entries(files).map(([file, content]) => ({
      compose: readComposeFile(content, file),
      dotenv,
      file,
      locate: createComposeLocator(content),
    }))
  );

  return [...reports.values()]
    .flat()
    .map(({ rule }) => rule.replace("docker-doctor/", ""));
};

const WINDOWS_PATH = String.raw`C:\x`;
const WINDOWS_TARGET = `\${T:-${WINDOWS_PATH}}`;

describe("entries of one service that merge", () => {
  // The documents merge before the .env file is read, so the two defaults say
  // nothing about the paths.
  test("two documents keep a socket that the .env file sets", () => {
    const first = service(`\${A:-/tmp:/same}`);
    const second = service(`\${B:-/tmp:/same}`);

    expect(
      rulesOfProject(
        { [FILE]: `${first}---\n${second}` },
        "A=/var/run/docker.sock:/one\nB=/tmp:/two\n"
      )
    ).toContain(SOCKET);
  });

  test("an override with a Windows path keeps the socket of the base", () => {
    expect(
      rulesOfProject({
        "compose.override.yaml": service(String.raw`/proc:C:\app`),
        "compose.yaml": service(`/var/run/docker.sock:${WINDOWS_TARGET}`),
      })
    ).toContain(SOCKET);
  });
});

test("the colon of a Windows drive in a default splits no volume", () => {
  expect(rulesOf("volumes", `/data:${WINDOWS_TARGET}:ro`)).not.toContain(
    "prefer-read-only-bind-mount"
  );
  expect(rulesOf("volumes", `/data:${WINDOWS_TARGET}`)).toContain(
    "prefer-read-only-bind-mount"
  );
});

test.each([
  [String.raw`C:\data:C:\app:ro`, false],
  [String.raw`C:\data:C:/app:ro`, false],
  [String.raw`C:\data:C:\app`, true],
  [String.raw`C:\data:C:\app:rw`, true],
])(
  "both drives of %s in one default are parts of a path",
  (paths, isWritable) => {
    const WRITABLE = "prefer-read-only-bind-mount";

    expect(rulesOf("volumes", `\${V:-${paths}}`).includes(WRITABLE)).toBe(
      isWritable
    );
    expect(rulesOf("volumes", paths).includes(WRITABLE)).toBe(isWritable);
  }
);

const DEPTHS = [8000, 64_000];
const MOST_TIMES_THE_SIZE = 4;

test("the time for nested defaults grows with their number", () => {
  const [short = 0, long = 0] = DEPTHS.map((depth) => {
    const nested = `\${A:-a`.repeat(depth) + "}".repeat(depth);
    const entry = `${nested}:/b`;

    return (
      leastCpuMilliseconds(() => {
        expect(fillSplitDefaults(entry)).toBe(entry);
      }) / depth
    );
  });

  expect(long).toBeLessThan(short * MOST_TIMES_THE_SIZE);
});

const SEED = 20_261_228;
const ENTRIES = 1000;
const TIMEOUT_MS = 60_000;

// An entry gets the findings of the one with its defaults written out.
test.each([
  ["ports", ["127.0.0.1", "0.0.0.0", "[::1]", "8080", "80", ":", ":", ""]],
  ["volumes", ["/", "/var/run/docker.sock", "data", "ro", ":", ":", "/b", ""]],
])(
  "%s say the same with their defaults filled in by hand",
  (key, parts) => {
    const random = createRandom(SEED);

    const pick = (values: readonly string[]) =>
      values[Math.floor(random() * values.length)] ?? "";

    const write = () => pick(parts) + pick(parts) + pick(parts);

    for (let index = 0; index < ENTRIES; index += 1) {
      const [before, first, inner, last, after] = Array.from(
        { length: 5 },
        write
      );

      const operator = pick([":-", "-"]);

      const written = `${before}\${A${operator}${first}\${B:-${inner}}${last}}${after}`;
      const filled = [before, first, inner, last, after].join("");

      expect([written, ...rulesOf(key, written)]).toEqual([
        written,
        ...rulesOf(key, filled),
      ]);
    }
  },
  TIMEOUT_MS
);
