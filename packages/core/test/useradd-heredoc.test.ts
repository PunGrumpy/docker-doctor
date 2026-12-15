import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { useraddNoLogInit } from "../src/rules/best-practices";

const check = (run: string) =>
  useraddNoLogInit.check(
    parseDockerfile(`FROM debian:12-slim\nRUN ${run}\n`),
    "Dockerfile"
  );

const USERADD = "useradd -u 1000000 -g app app";

describe("useradd-no-log-init in a heredoc", () => {
  test.each([
    `<<EOF\n${USERADD}\nEOF`,
    `bash -e <<'EOF'\ngroupadd -g 1000000 app && ${USERADD}\nEOF`,
    `/bin/sh <<EOF\nset -e\n${USERADD}\nEOF`,
    `set -e; bash <<EOF\nid app || ${USERADD}\nEOF`,
    `<<EOF\n# don't log\n${USERADD}\nEOF`,
    `cat <<EOF > /motd && ${USERADD}\nhello\nEOF`,
  ])("RUN %s is reported", (run) => {
    expect(check(run)).toHaveLength(1);
  });

  test("text that a heredoc writes to a file is not reported", () => {
    expect(check(`cat <<EOF > /setup.sh\ntrue; ${USERADD}\nEOF`)).toEqual([]);
  });
});
