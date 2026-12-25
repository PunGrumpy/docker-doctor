import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";
import { resolveHostVariables } from "../src/parsers/compose-host-variables";
import { leastCpuMilliseconds } from "./cpu-time";

const FILE = "compose.yaml";
const BROAD = "no-broad-bind-mount";
const SOCKET = "no-docker-socket-mount";
const WRITABLE = "prefer-read-only-bind-mount";

const MOUNT_RULES = new Set([BROAD, SOCKET, WRITABLE]);

const found = (volumes: string, resources = "") => {
  const source = `services:
  app:
    image: ghcr.io/acme/app:1.4.2
    volumes: [${volumes}]
${resources}`;

  const [diagnostics = []] = runComposeFiles([
    {
      compose: readComposeFile(source, FILE),
      file: FILE,
      locate: createComposeLocator(source),
    },
  ]).values();

  return diagnostics
    .map(({ rule }) => rule.replace("docker-doctor/", ""))
    .filter((rule) => MOUNT_RULES.has(rule));
};

// Every way a file can write one bind mount of the path.
const spellings = (hostPath: string, readOnly: boolean) => [
  JSON.stringify(`${hostPath}:/mnt/in${readOnly ? ":ro" : ""}`),
  JSON.stringify({
    read_only: readOnly,
    source: hostPath,
    target: "/mnt/in",
    type: "bind",
  }),
  JSON.stringify({
    read_only: readOnly,
    source: hostPath,
    target: "/mnt/in",
    type: `\${TYPE:-bind}`,
  }),
];

const HOMES = [
  "~",
  "$HOME",
  `\${HOME}`,
  `\${HOME:?}`,
  `\${HOME?set it}`,
  `\${HOME:-.}`,
  `\${HOME:-/srv}`,
  `\${USERPROFILE}`,
  `\${USERPROFILE:-$HOME}`,
  `\${USERPROFILE:-\${HOME:?}}`,
  `\${HOME:-\${USERPROFILE}}`,
  "/home/alice",
  `/home/\${USER}`,
];

describe("a path below the home directory, however it is written", () => {
  test.each(
    HOMES.flatMap((home) =>
      [
        "",
        "/",
        "/.ssh",
        "/work/../.aws",
        "/..",
        "/../bob/.ssh",
        "/../../etc",
      ].map((rest) => ({ hostPath: home + rest }))
    )
  )("$hostPath is broad", ({ hostPath }) => {
    for (const volume of spellings(hostPath, true)) {
      expect(found(volume)).toEqual([BROAD]);
    }

    for (const volume of spellings(hostPath, false)) {
      expect(found(volume)).toEqual([BROAD, WRITABLE]);
    }
  });

  test.each(
    HOMES.flatMap((home) =>
      ["/projects/site", "/projects/../media", `/\${DIR}`].map((rest) => ({
        hostPath: home + rest,
      }))
    )
  )("$hostPath is narrow", ({ hostPath }) => {
    for (const volume of spellings(hostPath, true)) {
      expect(found(volume)).toEqual([]);
    }
  });
});

const VARIABLES = ["$APP", `\${APP}`, `\${APP:?set a/b}`, `\${APP:+x}`];

describe("a variable with no default inside a path", () => {
  test.each(
    VARIABLES.flatMap((variable) => [
      `/var/lib/${variable}`,
      `/var/${variable}`,
      `/dev/${variable}`,
      `/${variable}`,
      `/${variable}/data`,
      `/home/${variable}/site`,
      `/srv/${variable}/data`,
      `./${variable}`,
      `${variable}/data`,
      `${variable}/..`,
    ]).map((hostPath) => ({ hostPath }))
  )("$hostPath names no broad directory", ({ hostPath }) => {
    for (const volume of spellings(hostPath, true)) {
      expect(found(volume)).toEqual([]);
    }

    expect(
      found(
        "data:/mnt/in:ro",
        `volumes: { data: { driver_opts: { type: none, o: bind, device: ${JSON.stringify(hostPath)} } } }`
      )
    ).toEqual([]);
  });

  test.each(
    VARIABLES.flatMap((variable) => [
      `/etc/${variable}`,
      `/var/lib/docker/${variable}`,
      `/${variable}/../etc`,
      `/home/${variable}`,
      `/home/${variable}/.ssh`,
      `../${variable}`,
    ]).map((hostPath) => ({ hostPath }))
  )("$hostPath is broad whatever it holds", ({ hostPath }) => {
    for (const volume of spellings(hostPath, true)) {
      expect(found(volume)).toEqual([BROAD]);
    }
  });
});

describe("the type of a long-syntax mount", () => {
  test.each([`\${T:-bind}`, `\${T:?set it}`, "$T"])(
    "%s leaves the path a bind mount",
    (type) => {
      const mount = { source: "/var/run/docker.sock", target: "/s", type };

      expect(found(JSON.stringify(mount))).toEqual([SOCKET]);
    }
  );

  test.each([`\${T:-volume}`, `\${T:-tmpfs}`])(
    "%s is no bind mount",
    (type) => {
      expect(
        found(JSON.stringify({ source: "/etc", target: "/s", type }))
      ).toEqual([]);
    }
  );
});

describe("the mode of a short-syntax mount", () => {
  test("a default counts", () => {
    expect(found(`"/srv/site:/s:\${MODE:-ro}"`)).toEqual([]);
    expect(found(`"/srv/site:/s:\${MODE:-rw}"`)).toEqual([WRITABLE]);
  });
});

describe("an engine socket behind a variable", () => {
  test.each([
    `\${XDG_RUNTIME_DIR}/docker.sock`,
    `\${XDG_RUNTIME_DIR}/podman/podman.sock`,
    `\${XDG_RUNTIME_DIR:?}/containerd/containerd.sock`,
  ])("%s is reported", (hostPath) => {
    for (const volume of spellings(hostPath, true)) {
      expect(found(volume)).toEqual([SOCKET]);
    }
  });

  test("another socket there is not, nor one that a read-only proxy mounts", () => {
    expect(found(`"\${XDG_RUNTIME_DIR}/pulse/native:/p:ro"`)).toEqual([]);

    const source = `services:
  proxy:
    image: tecnativa/docker-socket-proxy:0.3.0
    volumes: ["\${XDG_RUNTIME_DIR}/podman/podman.sock:/var/run/docker.sock:ro"]
`;

    const [diagnostics = []] = runComposeFiles([
      { compose: readComposeFile(source, FILE), file: FILE },
    ]).values();

    expect(diagnostics.filter(({ rule }) => rule.endsWith(SOCKET))).toEqual([]);
  });
});

describe("resolveHostVariables", () => {
  test.each([
    [`\${A:-x}/\${B-y}`, "x/y"],
    [`\${A:-\${B:-\${C:-x}}}`, "x"],
    [`\${A:-\${B:?m}}/x`, `\${B}/x`],
    [`\${HOME:+/opt}/x`, "/opt/x"],
    [`\${A:-{x}}/y`, "{x}/y"],
    ["$$HOME/x", "$$HOME/x"],
    [`$\${HOME}`, `$\${HOME}`],
    [`/x/\${A:-y`, `/x/\${A:-y`],
    [`/x/\${A:-\${B:-z}`, `/x/\${A:-\${B:-z}`],
  ])("reads %s as %s", (text, resolved) => {
    expect(resolveHostVariables(text)).toBe(resolved);
  });

  test.each([
    ["unclosed", `\${A:-`.repeat(40_000)],
    ["nested", `\${A:-`.repeat(40_000) + "}".repeat(40_000)],
    ["dollar signs", "$".repeat(200_000)],
    ["open braces", `\${A:-${"{".repeat(200_000)}`],
  ])("reads 200,000 characters of %s in linear time", (_name, text) => {
    expect(
      leastCpuMilliseconds(() => {
        resolveHostVariables(text);
      }, 1000)
    ).toBeLessThan(1000);
  });
});
