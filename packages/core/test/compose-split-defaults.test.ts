import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  parseDotEnv,
  runComposeFiles,
} from "../src/index";
import { fillSplitDefaults } from "../src/parsers/compose-host-variables";
import type { ComposeValue } from "../src/types/index";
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
const BROAD = "no-broad-bind-mount";

const service = (volume: string): string => `services:
  app:
    image: acme/app:1.4.2
    volumes: [${JSON.stringify(volume)}]
`;

const findingsOfProject = (files: Record<string, string>, env = "") => {
  const dotenv = parseDotEnv(env);

  const reports = runComposeFiles(
    Object.entries(files).map(([file, content]) => ({
      compose: readComposeFile(content, file),
      dotenv,
      file,
      locate: createComposeLocator(content),
    }))
  );

  return [...reports.values()].flat();
};

const rulesOfProject = (files: Record<string, string>, env = ""): string[] =>
  findingsOfProject(files, env).map(({ rule }) =>
    rule.replace("docker-doctor/", "")
  );

const places = (files: Record<string, string>): string[] =>
  findingsOfProject(files).map(
    ({ file, line, rule }) => `${file}:${line} ${rule}`
  );

const extending = (parent: string, child: string): string => `services:
  base:
    volumes: [${JSON.stringify(parent)}]
  app:
    image: acme/app:1.4.2
    extends: base
    volumes: [${JSON.stringify(child)}]
`;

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

  // `docker compose config` keeps both, since the default holds the path in
  // the container.
  test("an override mounted at a path in its default keeps the socket", () => {
    expect(
      rulesOfProject({
        "compose.override.yaml": service(
          `\${D:-/tmp:/two}:/var/run/docker.sock`
        ),
        "compose.yaml": service("/var/run/docker.sock:/var/run/docker.sock"),
      })
    ).toContain(SOCKET);
  });

  test.each([
    `/srv/none.sock:\${T:-/var/run/docker.sock}`,
    `\${D:-/srv/none.sock:/var/run/docker.sock}`,
    "/srv/none.sock:/var/run/docker.sock/",
    "/srv/none.sock:/var/run/../run/docker.sock",
  ])("the override %s takes the place of the socket", (volume) => {
    expect(
      findingsOfProject({
        "compose.override.yaml": service(volume),
        "compose.yaml": service("/var/run/docker.sock:/var/run/docker.sock"),
      }).filter(
        ({ file, rule }) => file === FILE && rule === `docker-doctor/${SOCKET}`
      )
    ).toEqual([]);
  });
});

test("a volume of a later document keeps its line when a default holds its path", () => {
  const yaml = `services:
  app:
    image: acme/app:1.4.2
    volumes: ["data:/x"]
---
services:
  app:
    volumes:
      - "\${D:-/etc:/x}"
`;

  expect(
    findingsOfProject({ [FILE]: yaml })
      .filter(({ rule }) => rule.endsWith(BROAD))
      .map(({ line }) => line)
  ).toEqual([9]);
});

const inheritedSockets = (volume: string): string[] =>
  rulesOfProject({
    [FILE]: extending("/var/run/docker.sock:/one", volume),
  }).filter((rule) => rule === SOCKET);

// The service that it extends is judged as well, so one finding is left.
test.each([`\${D:-/srv/a:/one}`, `/srv/a:\${T:-/one/}`])(
  "%s takes the place of a socket that the service inherits",
  (volume) => {
    expect(inheritedSockets("data:/x")).toHaveLength(2);
    expect(inheritedSockets(volume)).toHaveLength(1);
  }
);

const LONG_TARGETS = ["/one", "/one/", "/a/../one", `\${T:-/one/}`];

const longForm = (source: string, target: string) => ({
  source,
  target,
  type: "bind",
});

const mounting = (volume: ComposeValue): string =>
  JSON.stringify({ services: { app: { image: "a:1", volumes: [volume] } } });

// Compose stops at some of these pairs, since it takes the target of a long form
// as written. In each pair that it accepts, the override replaces the mount.
describe.each(LONG_TARGETS)("a long form at %s", (target) => {
  const risky: [rule: string, source: string][] = [
    [SOCKET, "/var/run/docker.sock"],
    [BROAD, "/etc"],
  ];

  test.each(risky)("is replaced by a short form: %s", (rule, source) => {
    for (const next of ["./one:/one", "./one:/one/", "./one:/b/../one"]) {
      expect(
        rulesOfProject({
          "compose.override.yaml": mounting(next),
          "compose.yaml": mounting(longForm(source, target)),
        })
      ).not.toContain(rule);
    }
  });

  test.each(risky)("replaces a short form: %s", (rule, source) => {
    for (const first of [`${source}:/one`, `${source}:/one/`]) {
      expect(
        rulesOfProject({
          "compose.override.yaml": mounting(longForm("./one", target)),
          "compose.yaml": mounting(first),
        })
      ).not.toContain(rule);
    }
  });

  test.each(risky)("leaves another path alone: %s", (rule, source) => {
    expect(
      rulesOfProject({
        "compose.override.yaml": mounting("./one:/one/two"),
        "compose.yaml": mounting(longForm(source, target)),
      })
    ).toContain(rule);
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

const PAIRS = 1500;

test(
  "a merged pair says the same with its defaults filled in by hand",
  () => {
    const random = createRandom(SEED);

    const pick = (values: readonly string[]) =>
      values[Math.floor(random() * values.length)] ?? "";

    // An entry with a default around some part of it, and the same without.
    const write = (): [written: string, filled: string] => {
      const source = pick(["/var/run/docker.sock", "/etc", "/tmp", "data"]);
      const target = pick(["/one", "/one/", "/a/../one", "/two", "/run/x"]);
      const filled = `${source}:${target}${pick(["", ":ro"])}`;

      const [start, end] = [random(), random()]
        .map((share) => Math.floor(share * (filled.length + 1)))
        .toSorted((left, right) => left - right);

      return [
        `${filled.slice(0, start)}\${${pick(["A", "B"])}:-${filled.slice(start, end)}}${filled.slice(end)}`,
        filled,
      ];
    };

    for (let index = 0; index < PAIRS; index += 1) {
      const [base, plainBase] = write();
      const [next, plainNext] = write();

      // Two entries that say the same give one finding, on either line.
      if (plainBase === plainNext) {
        continue;
      }

      expect([
        base,
        next,
        ...places({
          "compose.override.yaml": service(next),
          "compose.yaml": service(base),
        }),
      ]).toEqual([
        base,
        next,
        ...places({
          "compose.override.yaml": service(plainNext),
          "compose.yaml": service(plainBase),
        }),
      ]);

      expect([
        base,
        next,
        ...places({ [FILE]: extending(base, next) }),
      ]).toEqual([
        base,
        next,
        ...places({ [FILE]: extending(plainBase, plainNext) }),
      ]);
    }
  },
  TIMEOUT_MS
);
