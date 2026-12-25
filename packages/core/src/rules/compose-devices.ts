import {
  composeField,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import { normalizePath } from "../parsers/posix-path";
import { hasText } from "../text";
import type { ComposeMapping, ComposeValue } from "../types/index";
import { resolvedComposeString } from "./compose-mounts";

/** One entry of a service that hands the container raw devices of the host. */
export interface DeviceRisk {
  /** The entry as a message quotes it. */
  entry: string;
  field: "device_cgroup_rules" | "devices";
  index: number;
  /** What the entry does, after the word "which". */
  risk: string;
}

const READS_DISK =
  "lets it read the raw disk, every file of the host on it included";

// The names the kernel gives whole disks and their partitions, and the links
// udev and device mapper add for them. `mapper/control` is no disk.
const DISKS = [
  /^\/dev\/(?:[hsv]|xv)d[a-z]+\d*$/u,
  /^\/dev\/(?:nvme\d+n|mmcblk|dm-|md)\d+(?:p\d+)?$/u,
  /^\/dev\/disk\/by-[a-z]+\/./u,
  /^\/dev\/mapper\/(?!control$)./u,
];

const deviceSource = (device: ComposeValue): string | undefined => {
  if (!isComposeString(device)) {
    return resolvedComposeString(composeField(device, "source"));
  }

  return resolvedComposeString(device)?.split(":", 1)[0];
};

const deviceRisk = (source: string): string | undefined => {
  const path = normalizePath(source.trim());

  if (path === "/dev" || path === "/dev/") {
    return "gives it every device of the host, the raw disks included";
  }

  return DISKS.some((disk) => disk.test(path)) ? READS_DISK : undefined;
};

const CGROUP_RULE =
  /^(?<type>[abc]) (?<major>\d+|\*):(?:\d+|\*) (?<access>[rwm]{1,3})$/u;

// The block majors that the kernel assigns to disks (`devices.txt`): IDE,
// SCSI, SD cards, Xen and NVMe. The majors above 239 that device mapper and
// virtio get at run time do not tell which driver holds them.
const DISK_MAJORS = new Set([
  3, 8, 22, 65, 66, 67, 68, 69, 70, 71, 128, 129, 130, 131, 132, 133, 134, 135,
  179, 202, 259,
]);

// A rule opens a device only to a container that can make its node. That takes
// `m` and `MKNOD`, a capability a container has by default.
const cgroupRuleRisk = (rule: string): string | undefined => {
  const { access, major, type } = CGROUP_RULE.exec(rule.trim())?.groups ?? {};

  if (!access?.includes("m") || access.replaceAll("m", "") === "") {
    return undefined;
  }

  if (type === "c") {
    return undefined;
  }

  if (major === "*") {
    return "opens every disk of the host to it";
  }

  return DISK_MAJORS.has(Number(major)) ? READS_DISK : undefined;
};

const CAP_PREFIX = /^CAP_/u;

// Compose passes `cap_add` to Docker, which reads names in any case and
// with or without the `CAP_` prefix. An entry that still depends on a
// variable is unknown and normalizes to "", which names no capability.
export const normalizeCapability = (entry: ComposeValue): string =>
  (resolvedComposeString(entry) ?? "")
    .trim()
    .toUpperCase()
    .replace(CAP_PREFIX, "");

const holdsCapability = (
  entries: ComposeValue | undefined,
  names: ReadonlySet<string>
): boolean =>
  isComposeSequence(entries) &&
  entries.some((entry) => names.has(normalizeCapability(entry)));

const MAKES_NODES = new Set(["ALL", "MKNOD"]);

const canMakeNodes = ({
  cap_add: capAdd,
  cap_drop: capDrop,
}: ComposeMapping): boolean =>
  !holdsCapability(capDrop, MAKES_NODES) ||
  holdsCapability(capAdd, MAKES_NODES);

const entriesAtRisk = (
  field: DeviceRisk["field"],
  entries: ComposeValue | undefined,
  read: (entry: ComposeValue) => string | undefined,
  riskOf: (value: string) => string | undefined
): DeviceRisk[] =>
  isComposeSequence(entries)
    ? entries.flatMap((entry, index) => {
        const value = read(entry);
        const risk = hasText(value) ? riskOf(value) : undefined;

        return risk === undefined || value === undefined
          ? []
          : [
              {
                entry: isComposeString(entry) ? entry.trim() : value,
                field,
                index,
                risk,
              },
            ];
      })
    : [];

/**
 * The `devices` and `device_cgroup_rules` entries that reach the disks of the
 * host. A device that serves one purpose, such as `/dev/dri` or a serial port,
 * is what the two settings are for.
 */
export const deviceRisks = (config: ComposeMapping): DeviceRisk[] => [
  ...entriesAtRisk("devices", config.devices, deviceSource, deviceRisk),
  ...(canMakeNodes(config)
    ? entriesAtRisk(
        "device_cgroup_rules",
        config.device_cgroup_rules,
        resolvedComposeString,
        cgroupRuleRisk
      )
    : []),
];
