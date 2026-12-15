import { describe, expect, test } from "bun:test";

import { usePipefail } from "../src/rules/best-practices";

const { help } = usePipefail;

describe("use-pipefail help", () => {
  test("names the ways to choose a shell before a bare set -o pipefail", () => {
    const execForm = help.indexOf('RUN ["/bin/bash", "-c"');
    const shell = help.indexOf('SHELL ["/bin/bash", "-o", "pipefail", "-c"]');
    const bare = help.indexOf("`set -o pipefail &&`");

    expect(execForm).toBeGreaterThan(-1);
    expect(shell).toBeGreaterThan(execForm);
    expect(bare).toBeGreaterThan(shell);
  });

  test("says where a bare set -o pipefail works", () => {
    const limits = help.slice(help.indexOf("`set -o pipefail &&`"));

    expect(limits).toContain("Alpine");
    expect(limits).toContain("not on every Debian-based image");
  });

  test("stays under 350 characters", () => {
    expect(help.length).toBeLessThan(350);
  });
});
