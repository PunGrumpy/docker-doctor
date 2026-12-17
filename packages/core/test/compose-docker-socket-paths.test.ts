import { describe, expect, test } from "bun:test";

import {
  noBroadBindMount,
  noDockerSocketMount,
  preferReadOnlyBindMount,
} from "../src/rules/compose-security";
import type { ComposeValue } from "../src/types/index";

const serviceWith = (volume: ComposeValue, image = "my-app:1.2.0") => ({
  services: { web: { image, volumes: [volume] } },
});

const findings = (volume: ComposeValue, image?: string) =>
  [noDockerSocketMount, noBroadBindMount, preferReadOnlyBindMount].flatMap(
    (rule) =>
      rule
        .check(serviceWith(volume, image), "compose.yml")
        .map(({ message, rule: key }) => ({ key, message }))
  );

const SOCKET_RULE = "docker-doctor/no-docker-socket-mount";

describe("no-docker-socket-mount beyond the plain socket path", () => {
  test.each([
    "/var/run/docker.sock.raw:/var/run/docker.sock",
    "/run/podman/podman.sock:/var/run/docker.sock",
    {
      source: "/run/user/1000/podman/podman.sock",
      target: "/var/run/docker.sock",
      type: "bind",
    },
  ])("%p is one socket finding", (volume) => {
    const found = findings(volume);

    expect(found).toHaveLength(1);
    expect(found[0].key).toBe(SOCKET_RULE);
    expect(found[0].message).toContain("bind-mounts the Docker socket");
  });

  test.each([
    "/var/run:/var/run:ro",
    "/var/run/:/var/run",
    "/run:/host-run",
    { read_only: true, source: "/run", target: "/run", type: "bind" },
  ])("%p is one finding that names the directory", (volume) => {
    const found = findings(volume);

    expect(found).toHaveLength(1);
    expect(found[0].key).toBe(SOCKET_RULE);
    expect(found[0].message).toContain("which contains the Docker socket");
  });

  test("a subdirectory of /var/run is not the socket", () => {
    const found = findings("/var/run/postgresql:/var/run/postgresql");

    expect(found.map(({ key }) => key)).not.toContain(SOCKET_RULE);
  });

  test("a top-level bind volume of /var/run is still reported", () => {
    const composeContent = {
      services: { web: { image: "my-app:1.2.0", volumes: ["run:/host-run"] } },
      volumes: {
        run: { driver_opts: { device: "/var/run", o: "bind", type: "none" } },
      },
    };

    expect(noBroadBindMount.check(composeContent, "compose.yml")).toHaveLength(
      1
    );
  });

  test("a socket proxy that mounts the whole directory is still reported", () => {
    const found = findings(
      "/var/run:/var/run:ro",
      "tecnativa/docker-socket-proxy:0.3.0"
    );

    expect(found).toHaveLength(1);
    expect(found[0].key).toBe(SOCKET_RULE);
  });

  test("a socket proxy may still mount the socket itself", () => {
    expect(
      findings(
        "/var/run/docker.sock:/var/run/docker.sock:ro",
        "tecnativa/docker-socket-proxy:0.3.0"
      )
    ).toHaveLength(0);
  });
});
