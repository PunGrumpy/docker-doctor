import { describe, expect, test } from "bun:test";

import { noBroadBindMount } from "../src/rules/compose-security";
import type { ComposeValue } from "../src/types/index";

const broadMounts = (volume: ComposeValue) =>
  noBroadBindMount.check(
    { services: { web: { volumes: [volume] } } },
    "compose.yml"
  );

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
