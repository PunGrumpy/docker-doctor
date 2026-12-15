import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { runComposeFiles } from "../src/runners/compose-runner";

const FILE = "compose.yaml";
const OVERRIDE = "compose.override.yaml";

const MOUNT_RULES = new Set([
  "no-broad-bind-mount",
  "no-docker-socket-mount",
  "prefer-read-only-bind-mount",
]);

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

      return MOUNT_RULES.has(key) ? [{ file, key, line, message }] : [];
    })
  );

const locations = (files: Record<string, string>) =>
  scan(files).map(({ file, key, line }) => `${file}:${line} ${key}`);

// The volume is declared first, so `device` is on line 6.
const withVolume = (volume: string, use = "rootfs:/host") => `volumes:
  rootfs:
    ${volume}
services:
  web:
    image: nginx:1.27
    volumes:
      - ${use}
`;

const bindOf = (device: string, o = "bind", driver = "driver: local") =>
  `${driver}
    driver_opts:
      type: none
      device: ${device}
      o: ${o}`;

const REPORTED = ["compose.yaml:6 no-broad-bind-mount"];

describe("a named volume that bind-mounts a host path", () => {
  test("is reported at its device line, by the volume's name", () => {
    const findings = scan({ [FILE]: withVolume(bindOf("/")) });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ key: "no-broad-bind-mount", line: 6 });
    expect(findings[0]?.message).toStartWith(
      "Volume 'rootfs' bind-mounts '/', the host's root filesystem."
    );
  });

  test.each([
    ["no driver", bindOf("/", "bind", "labels: {}")],
    ["a null driver", bindOf("/", "bind", "driver:")],
    ["bind,ro", bindOf("/", '"bind,ro"')],
    ["rbind", bindOf("/", "rbind")],
    ["a home directory", bindOf("~/.ssh")],
    ["a host system directory", bindOf("/etc")],
    ["a broad default", bindOf(`"\${ROOT:-/}"`)],
  ])("%s: is reported", (_name, volume) => {
    expect(locations({ [FILE]: withVolume(volume) })).toEqual(REPORTED);
  });

  test.each([
    ["a project path", bindOf("./data")],
    ["a path under the project directory", bindOf(`"\${PWD}/data"`)],
    ["a path with no known start", bindOf(`"\${DATA_DIR}/pg"`)],
    ["a narrow host path", bindOf("/srv/app-data")],
    ["another driver", bindOf("/", "bind", "driver: example/plugin")],
    ["no bind option", bindOf("/", "noatime")],
    ["no device", "driver_opts: { type: none, o: bind }"],
    [
      "NFS",
      'driver_opts: { type: nfs, o: "addr=10.0.0.1,rw", device: ":/export" }',
    ],
    ["tmpfs", "driver_opts: { type: tmpfs, device: tmpfs }"],
    ["driver_opts that is a list", "driver_opts: [bind]"],
    ["a plain volume", "name: data"],
  ])("%s: is not reported", (_name, volume) => {
    expect(locations({ [FILE]: withVolume(volume) })).toEqual([]);
  });

  test("the CA bundle mounted read-only is not reported", () => {
    const volume = bindOf("/etc/ssl/certs");

    expect(
      locations({ [FILE]: withVolume(volume, "rootfs:/etc/ssl/certs:ro") })
    ).toEqual([]);
    expect(
      locations({ [FILE]: withVolume(volume, "rootfs:/etc/ssl/certs") })
    ).toEqual(REPORTED);
  });

  test("the long syntax uses the volume too", () => {
    expect(
      locations({
        [FILE]: withVolume(
          bindOf("/"),
          "{ type: volume, source: rootfs, target: /host }"
        ),
      })
    ).toEqual(REPORTED);
  });

  test("a volume no service uses is not reported", () => {
    expect(
      locations({ [FILE]: withVolume(bindOf("/"), "other:/host") })
    ).toEqual([]);
  });

  test("a volume two services and a pre_start step use is reported once", () => {
    expect(
      locations({
        [FILE]: `${withVolume(bindOf("/"))}  worker:
    volumes:
      - rootfs:/host:ro
    pre_start:
      - command: ./chown.sh
        volumes:
          - rootfs:/host
  child:
    extends: worker
`,
      })
    ).toEqual(REPORTED);
  });

  test("a volume only a pre_start step uses is reported", () => {
    expect(
      locations({
        [FILE]: `volumes:
  rootfs:
    driver_opts: { type: none, o: bind, device: / }
services:
  web:
    pre_start:
      - command: ./chown.sh
        volumes: ["rootfs:/host"]
`,
      })
    ).toEqual(["compose.yaml:3 no-broad-bind-mount"]);
  });
});

const overrideDevice = (device: string) => `volumes:
  rootfs:
    driver_opts:
      device: ${device}
services:
  db:
    image: postgres:17
`;

describe("a named volume in a base and override pair", () => {
  const BIND = `volumes:
  rootfs:
    driver_opts:
      type: none
      o: bind
      device: /
`;

  // A file with no service of its own gets no findings.
  const DECLARES = `${BIND}services:
  db:
    image: postgres:17
`;

  const USES = `services:
  web:
    volumes:
      - rootfs:/host
`;

  test.each([
    ["the base declares it and the override uses it", DECLARES, USES, FILE],
    ["the override declares it and the base uses it", USES, DECLARES, OVERRIDE],
  ])("%s: one finding where the device is", (_name, base, override, file) => {
    expect(locations({ [FILE]: base, [OVERRIDE]: override })).toEqual([
      `${file}:6 no-broad-bind-mount`,
    ]);
  });

  test("a device the override changes is judged and reported there", () => {
    expect(
      locations({ [FILE]: BIND + USES, [OVERRIDE]: overrideDevice("./data") })
    ).toEqual([]);
    expect(
      locations({ [FILE]: BIND + USES, [OVERRIDE]: overrideDevice("/etc") })
    ).toEqual(["compose.override.yaml:4 no-broad-bind-mount"]);
  });

  test("a direct mount is reported once, on the file that writes it", () => {
    const mount = `services:
  web:
    volumes:
      - /:/host:ro
`;

    expect(locations({ [FILE]: mount, [OVERRIDE]: mount })).toEqual([
      "compose.yaml:4 no-broad-bind-mount",
    ]);
    expect(
      locations({
        [FILE]: mount,
        [OVERRIDE]: `services:
  web:
    volumes: !override
      - ~:/home/agent:ro
`,
      })
    ).toEqual(["compose.override.yaml:4 no-broad-bind-mount"]);
  });
});
