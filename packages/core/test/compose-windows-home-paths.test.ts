import { describe, expect, test } from "bun:test";

import { noBroadBindMount } from "../src/rules/compose-security";
import type { ComposeValue } from "../src/types/index";

const broadMountReasons = (volume: ComposeValue): string[] =>
  noBroadBindMount
    .check({ services: { web: { volumes: [volume] } } }, "compose.yml")
    .map(({ message }) => message.replaceAll(/'[^']*'/gu, "'<path>'"));

describe("no-broad-bind-mount on Windows paths under C:\\Users", () => {
  test.each([
    {
      unix: "/Users/alice/.ssh:/root/.ssh:ro",
      windows: "C:\\Users\\alice\\.ssh:/root/.ssh:ro",
    },
    {
      unix: "/Users/alice:/home/agent:ro",
      windows: "C:\\Users\\alice:/home/agent:ro",
    },
    {
      unix: "/Users/alice:/home/agent:ro",
      windows: "c:/users/alice:/home/agent:ro",
    },
    {
      unix: "/Users/alice/.aws:/root/.aws",
      windows: "c:\\USERS\\alice\\.aws:/root/.aws",
    },
    {
      unix: "/Users/Public/data:/data",
      windows: "C:\\Users\\Public\\data:/data",
    },
    { unix: "/Users/.cache:/cache", windows: "C:\\Users\\.cache:/cache" },
    { unix: "/Users:/homes", windows: "C:\\Users:/homes" },
    {
      unix: { source: "/Users/alice", target: "/home/agent", type: "bind" },
      windows: {
        source: "C:\\Users\\alice",
        target: "/home/agent",
        type: "bind",
      },
    },
    {
      unix: { source: "/Users/alice/.ssh", target: "/root/.ssh", type: "bind" },
      windows: {
        source: "C:\\Users\\alice\\.ssh",
        target: "/root/.ssh",
        type: "bind",
      },
    },
  ])("$windows is reported like $unix", ({ unix, windows }) => {
    expect(broadMountReasons(windows)).toEqual(broadMountReasons(unix));
  });

  test("the home and credential mounts are reported", () => {
    expect(
      broadMountReasons("C:\\Users\\alice\\.ssh:/root/.ssh:ro")[0]
    ).toContain("a hidden directory under the home directory");
    expect(broadMountReasons("C:\\Users\\alice:/home/agent:ro")[0]).toContain(
      "the whole home directory"
    );
  });

  test.each([
    "D:\\data\\app:/app",
    "D:\\Users2\\alice:/app",
    "C:\\Users\\alice\\src\\app:/app",
  ])("%s is a plain host path", (volume) => {
    expect(broadMountReasons(volume)).toHaveLength(0);
  });
});
