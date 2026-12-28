import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeRules,
} from "../src/index";
import type { ComposeValue } from "../src/index";

const FILE = "compose.yaml";
const RULE = "docker-doctor/no-weakened-confinement";

const findings = (config: Record<string, ComposeValue>) => {
  const yaml = JSON.stringify(
    { services: { app: { image: "acme/app:1.4.2", ...config } } },
    null,
    1
  );

  return runComposeRules(
    readComposeFile(yaml, FILE).document,
    FILE,
    undefined,
    undefined,
    createComposeLocator(yaml)
  ).filter(({ rule }) => rule === RULE);
};

const DISKS = [
  "/dev",
  "/dev/",
  "//dev/./",
  "/dev/sda",
  "/dev/sdb1",
  "/dev/sdaa",
  "/dev/hda",
  "/dev/vda1",
  "/dev/xvdf",
  "/dev/nvme0n1",
  "/dev/nvme0n1p2",
  "/dev/mmcblk0",
  "/dev/mmcblk0p1",
  "/dev/md0",
  "/dev/md127p1",
  "/dev/dm-0",
  "/dev/mapper/vg-root",
  "/dev/disk/by-id/ata-disk",
  "/dev/disk/by-uuid/0a1b",
  `\${DISK:-/dev/sda}`,
];

const NARROW = [
  "/dev/dri",
  "/dev/dri/renderD128",
  "/dev/fuse",
  "/dev/kvm",
  "/dev/mapper/control",
  "/dev/mem",
  "/dev/net/tun",
  "/dev/snd",
  "/dev/serial/by-id/usb-stick",
  "/dev/shm",
  "/dev/ttyUSB0",
  "/dev/video0",
  "/dev/bus/usb",
  "nvidia.com/gpu=all",
  "sda",
  `\${DISK}`,
  `/dev/\${DISK}`,
];

// The two forms Compose reads, with the target and the permissions it takes.
const spellings = (source: string): ComposeValue[] => [
  source,
  `${source}:/data`,
  `${source}:/data:r`,
  { source },
  { permissions: "r", source, target: "/data" },
];

describe("devices", () => {
  test.each(DISKS.flatMap(spellings))("%p reaches the disks", (device) => {
    expect(findings({ devices: ["/dev/fuse", device] })).toHaveLength(1);
  });

  test.each(NARROW.flatMap(spellings))("%p serves one purpose", (device) => {
    expect(findings({ devices: [device] })).toEqual([]);
  });

  test("a disk is reported at its own line", () => {
    const [finding] = findings({ devices: ["/dev/fuse", "/dev/sda"] });

    // `services`, `app`, `image`, `devices` and the first entry come before.
    expect(finding?.line).toBe(7);
  });
});

const OPEN_RULES = [
  "a *:* rwm",
  "a *:* mr",
  "b *:* rwm",
  "b 8:* rwm",
  "b 8:0 mw",
  "b 259:* rmw",
  "b 132:* rwm",
  " b 8:* rwm ",
  `\${RULE:-b 8:* rwm}`,
];

const CLOSED_RULES = [
  "c 188:* rmw",
  "c *:* rwm",
  "c 8:* rwm",
  "b 7:* rmw",
  "b 253:* rmw",
  // The example of Docker's own documentation.
  "a 7:* rmw",
  // No `m`, so the container cannot make the node.
  "b 8:* rw",
  // Nothing but `m`, so it cannot open the node it makes.
  "a *:* m",
  "b 8:*",
  `\${RULE}`,
];

describe("device_cgroup_rules", () => {
  test.each(OPEN_RULES)("%p opens the disks", (rule) => {
    expect(findings({ device_cgroup_rules: [rule] })).toHaveLength(1);
  });

  test.each(CLOSED_RULES)("%p does not", (rule) => {
    expect(findings({ device_cgroup_rules: [rule] })).toEqual([]);
  });

  test.each([["ALL"], ["MKNOD"], ["cap_mknod"]])(
    "nothing opens once cap_drop holds %p",
    (dropped) => {
      const config = {
        cap_drop: [dropped],
        device_cgroup_rules: ["a *:* rwm"],
      };

      expect(findings(config)).toEqual([]);
      expect(findings({ ...config, cap_add: ["MKNOD"] })).toHaveLength(1);
    }
  );
});
