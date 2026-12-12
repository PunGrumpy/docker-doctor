import { describe, expect, test } from "bun:test";

import {
  noBroadBindMount,
  noDockerSocketMount,
} from "../src/rules/compose-security";
import type { ComposeValue } from "../src/types/index";

const serviceWith = (volume: ComposeValue): ComposeValue => ({
  services: { web: { volumes: [volume] } },
});

const broadMounts = (volume: ComposeValue) =>
  noBroadBindMount.check(serviceWith(volume), "compose.yml");

const socketMounts = (volume: ComposeValue) =>
  noDockerSocketMount.check(serviceWith(volume), "compose.yml");

const ENGINE_PIPE = "\\\\.\\pipe\\docker_engine";

const npipeEngineMount = {
  source: ENGINE_PIPE,
  target: ENGINE_PIPE,
  type: "npipe",
};

describe("no-broad-bind-mount on paths under /home/<user>", () => {
  test("a project directory under a user's home is not reported", () => {
    expect(
      broadMounts("/home/alice/site:/usr/share/nginx/html:ro")
    ).toHaveLength(0);
  });

  test.each([
    { reason: "the whole home directory", volume: "/home/alice:/data" },
    {
      reason: "a hidden directory under the home directory",
      volume: "/home/alice/.ssh:/root/.ssh:ro",
    },
    { reason: "a host system directory", volume: "/home:/homes" },
  ])("$volume is reported as $reason", ({ reason, volume }) => {
    const diagnostics = broadMounts(volume);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain(reason);
  });
});

describe("no-docker-socket-mount on the Docker engine pipe", () => {
  test.each([
    {
      count: 1,
      name: "type: npipe with backslashes",
      volume: npipeEngineMount,
    },
    {
      count: 1,
      name: "type: npipe with forward slashes",
      volume: {
        source: "//./pipe/docker_engine",
        target: "//./pipe/docker_engine",
        type: "npipe",
      },
    },
    {
      count: 1,
      name: "type: npipe with the pipe as an interpolation default",
      volume: {
        source: `\${PIPE:-${ENGINE_PIPE}}`,
        target: ENGINE_PIPE,
        type: "npipe",
      },
    },
    {
      count: 0,
      name: "type: npipe on another pipe",
      volume: {
        source: "\\\\.\\pipe\\some_other_pipe",
        target: "\\\\.\\pipe\\some_other_pipe",
        type: "npipe",
      },
    },
    {
      count: 1,
      name: "type: npipe with the pipe name in another case",
      volume: {
        source: "\\\\.\\PIPE\\Docker_Engine",
        target: ENGINE_PIPE,
        type: "npipe",
      },
    },
    {
      count: 1,
      name: "short syntax with the pipe name in another case",
      volume: `\\\\.\\PIPE\\Docker_Engine:${ENGINE_PIPE}`,
    },
    {
      count: 1,
      name: "short syntax with a variable source and the engine pipe as target",
      volume: `\${DOCKER_PIPE}://./pipe/docker_engine`,
    },
    {
      count: 0,
      name: "a socket path in another case, which is another file on Linux",
      volume: "/var/run/Docker.sock:/var/run/Docker.sock",
    },
    {
      count: 1,
      name: "type: npipe with a variable source and the engine pipe as target",
      volume: {
        source: `\${DOCKER_PIPE}`,
        target: ENGINE_PIPE,
        type: "npipe",
      },
    },
    {
      count: 0,
      name: "type: npipe with a variable source and another pipe as target",
      volume: {
        source: `\${OTHER_PIPE}`,
        target: "\\\\.\\pipe\\other",
        type: "npipe",
      },
    },
    {
      count: 0,
      name: "type: npipe on a pipe whose name only starts like the engine's",
      volume: {
        source: `${ENGINE_PIPE}_proxy`,
        target: `${ENGINE_PIPE}_proxy`,
        type: "npipe",
      },
    },
    {
      count: 1,
      name: "the short syntax",
      volume: `${ENGINE_PIPE}:${ENGINE_PIPE}`,
    },
    {
      count: 0,
      name: "type: volume",
      volume: { source: "data", target: "/data", type: "volume" },
    },
  ])("$name gives $count finding", ({ count, volume }) => {
    expect(socketMounts(volume)).toHaveLength(count);
  });

  test("the engine pipe is not also reported as a broad bind mount", () => {
    expect(broadMounts(npipeEngineMount)).toHaveLength(0);
  });
});
