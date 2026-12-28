import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseDotEnv,
  readComposeFile,
  runComposeFiles,
} from "../src/index";

const MOUNT_RULES = new Set(["no-broad-bind-mount", "no-docker-socket-mount"]);

const scan = (files: Record<string, string>, dotenv?: string) =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        dotenv: dotenv === undefined ? undefined : parseDotEnv(dotenv),
        file,
        locate: createComposeLocator(yaml),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics.flatMap(({ line, rule }) => {
      const key = rule.replace("docker-doctor/", "");

      return MOUNT_RULES.has(key) ? [`${file}:${line} ${key}`] : [];
    })
  );

const FILE = "compose.yaml";
const ROOTS = ["configs", "secrets"] as const;

const GRANTS = [
  "[host]",
  "[{ source: host }]",
  "[{ source: host, target: /anywhere }]",
  `["\${NAME:-host}"]`,
];

// The host path is on line 3.
const withFile = (root: string, grant: string, hostPath: string) => `${root}:
  host:
    file: "${hostPath}"
services:
  app:
    image: ghcr.io/acme/app:1.4.2
    ${root}: ${grant}
`;

const combinations = (paths: readonly string[]) =>
  paths.flatMap((hostPath) =>
    ROOTS.flatMap((root) => GRANTS.map((grant) => ({ grant, hostPath, root })))
  );

describe("a config or secret that mounts a host path", () => {
  test.each(
    combinations([
      "/var/run/docker.sock",
      "/run/docker.sock",
      "/var/run",
      "/run/",
      "~/.docker/run/docker.sock",
      `\${SOCK:-/var/run/docker.sock}`,
      `\${DIR}/docker.sock`,
      "//./pipe/docker_engine",
    ])
  )(
    "$hostPath in $root with $grant is the Docker socket",
    ({ grant, hostPath, root }) => {
      expect(scan({ [FILE]: withFile(root, grant, hostPath) })).toEqual([
        "compose.yaml:3 no-docker-socket-mount",
      ]);
    }
  );

  test.each(
    combinations([
      "/",
      "/etc",
      "/etc/",
      "/root",
      "/home/alice",
      "~",
      "$HOME",
      "~/.ssh",
      "/home/alice/.aws",
      "~/.azure",
      "/Users/alice/.config",
      "..",
      "../..",
      "/proc/1/root",
      "/run/containerd/containerd.sock",
      "C:/",
    ])
  )(
    "$hostPath in $root with $grant is a broad mount",
    ({ grant, hostPath, root }) => {
      expect(scan({ [FILE]: withFile(root, grant, hostPath) })).toEqual([
        "compose.yaml:3 no-broad-bind-mount",
      ]);
    }
  );

  test.each(
    combinations([
      "./app.conf",
      "../shared/db.txt",
      "~/.npmrc",
      "~/.ssh/id_ed25519",
      "/etc/ssl/private/site.key",
      "/run/secrets/db",
      "/srv/app.conf",
      `\${SECRET_FILE}`,
    ])
  )(
    "$hostPath in $root with $grant is one file",
    ({ grant, hostPath, root }) => {
      expect(scan({ [FILE]: withFile(root, grant, hostPath) })).toEqual([]);
    }
  );

  test("is reported once, however many containers use it", () => {
    expect(
      scan({
        [FILE]: `configs: { host: { file: / } }
services:
  a: { image: "a:1", configs: [host] }
  b: { image: "b:1", configs: [host] }
`,
      })
    ).toEqual(["compose.yaml:1 no-broad-bind-mount"]);
  });

  test("is not reported when no container uses it, or without a file", () => {
    expect(
      scan({
        [FILE]: `configs:
  unused: { file: / }
  inline: { content: "/var/run/docker.sock" }
services:
  app: { image: "a:1", configs: [inline, missing] }
`,
      })
    ).toEqual([]);
  });

  test("is reported for a pre_start step", () => {
    expect(
      scan({
        [FILE]: `secrets: { host: { file: /var/run/docker.sock } }
services:
  app:
    image: a:1
    pre_start: [{ image: "b:1", secrets: [host] }]
`,
      })
    ).toEqual(["compose.yaml:1 no-docker-socket-mount"]);
  });

  test("a read-only socket proxy may take the socket, another container not", () => {
    const proxy = `secrets: { host: { file: /var/run/docker.sock } }
services:
  proxy:
    image: tecnativa/docker-socket-proxy:0.3.0
    secrets: [{ source: host, target: /var/run/docker.sock }]
`;

    expect(scan({ [FILE]: proxy })).toEqual([]);
    expect(
      scan({ [FILE]: `${proxy}  app: { image: "a:1", secrets: [host] }\n` })
    ).toEqual(["compose.yaml:1 no-docker-socket-mount"]);
  });
});

const BASE = `services:
  app:
    image: ghcr.io/acme/app:1.4.2
    configs: [shared]
    secrets: [shared]
    volumes: ["shared:/data"]
configs: { shared: { file: ./app.conf } }
secrets: { shared: { file: ./db.txt } }
volumes: { shared: {} }
`;

const REDIRECTS = [
  { name: "configs", setting: "{ shared: { file: / } }" },
  { name: "secrets", setting: "{ shared: { file: / } }" },
  {
    name: "volumes",
    setting: "{ shared: { driver_opts: { type: none, o: bind, device: / } } }",
  },
];

describe("a file with only top-level keys over a base", () => {
  test.each(
    ["compose.override.yaml", "compose.prod.yaml"].flatMap((overlay) =>
      REDIRECTS.map((redirect) => ({ ...redirect, overlay }))
    )
  )("$overlay with only $name is judged", ({ name, overlay, setting }) => {
    expect(scan({ [FILE]: BASE, [overlay]: `${name}: ${setting}\n` })).toEqual([
      `${overlay}:1 no-broad-bind-mount`,
    ]);
  });

  test("a path from the .env file counts", () => {
    expect(
      scan(
        {
          [FILE]: BASE,
          "compose.prod.yaml": `configs: { shared: { file: "\${CONF}" } }\n`,
        },
        "CONF=/etc"
      )
    ).toEqual(["compose.prod.yaml:1 no-broad-bind-mount"]);
  });

  test("a name the base does not use changes nothing", () => {
    expect(
      scan({
        [FILE]: BASE,
        "compose.prod.yaml": "configs: { other: { file: / } }\n",
      })
    ).toEqual([]);
  });
});
