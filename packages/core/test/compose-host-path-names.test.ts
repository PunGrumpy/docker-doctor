import { describe, expect, test } from "bun:test";

import { classifyHostPath } from "../src/rules/compose-mounts";
import { noDockerSocketMount } from "../src/rules/compose-security";

const DRIVES = [
  "C:",
  "c:",
  "/mnt/c",
  "/mnt/C",
  "/host_mnt/c",
  "/run/desktop/mnt/host/c",
  "/c",
  "//mnt/./c",
];

const BELOW_DRIVE = [
  ["/", "root"],
  ["/Users/alice", "home"],
  ["/users/alice/.ssh", "home-dotfile"],
  ["/Users/alice/projects/site", "host"],
  ["/Users", "system"],
  ["/work/site", "host"],
] as const;

describe("one host directory under each of its names", () => {
  test.each(
    DRIVES.flatMap((drive) =>
      BELOW_DRIVE.map(([below, scope]) => [drive + below, scope] as const)
    )
  )("%s is %s", (hostPath, scope) => {
    expect(classifyHostPath(hostPath)).toBe(scope);
  });

  test.each([
    "/etc",
    "/etc/shadow",
    "/var",
    "/var/lib",
    "/var/run",
    "/var/folders/ab",
    "/var/www",
  ])("/private%s is the same directory", (hostPath) => {
    expect(classifyHostPath(`/private${hostPath}`)).toBe(
      classifyHostPath(hostPath)
    );
  });

  test("the directory of the Docker socket is known on macOS too", () => {
    const content = {
      services: { app: { volumes: ["/private/var/run:/host"] } },
    };

    expect(noDockerSocketMount.check(content, "compose.yaml")).toHaveLength(1);
  });

  test.each([
    "/var/lib/containers",
    "/var/lib/containers/storage",
    "/var/lib/kubelet",
    "/var/lib/kubelet/pods",
    "/var/snap/docker",
    "/var/snap/docker/common/var-lib-docker",
  ])("%s holds the state of a container runtime", (hostPath) => {
    expect(classifyHostPath(hostPath)).toBe("system");
  });

  test.each([
    "/mnt/cache",
    "/mnt/d",
    "/mnt/data",
    "/mnt",
    "/cache",
    "/d/Users/alice",
    "/srv/c",
    "/srv/mnt/c",
    "/private",
    "/private/srv/build",
    "/private/etcetera",
    "/var/lib/containers-data",
    "/var/snap/other",
  ])("%s is an ordinary path", (hostPath) => {
    expect(classifyHostPath(hostPath)).toBe("host");
  });
});
