import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

// The rules that read the commands of a RUN.
const RUN_RULES = new Set([
  "docker-doctor/avoid-dev-dependencies",
  "docker-doctor/avoid-run-cd",
  "docker-doctor/clean-package-cache",
  "docker-doctor/combine-apt-update-install",
  "docker-doctor/use-pipefail",
]);

const BODY = ["apt-get update && apt-get install -y curl", "cd /srv", "npm ci"];

const rulesOf = (run: string): string[] =>
  [
    ...new Set(
      runDockerfileRules(
        parseDockerfile(
          ["FROM node:22", `RUN ${run}`, ...BODY, "EOF", "USER app"].join("\n")
        ),
        "Dockerfile",
        []
      )
        .map(({ rule }) => rule.replace("docker-doctor/", ""))
        .filter((rule) => RUN_RULES.has(`docker-doctor/${rule}`))
    ),
  ].toSorted();

const SCRIPT = ["avoid-dev-dependencies", "clean-package-cache"];

describe("a heredoc on stdin", () => {
  test.each([
    "<<EOF",
    "<<EOF sh",
    "bash <<EOF",
    "<<EOF env sh",
    "<<EOF exec sh",
    "<<EOF busybox sh",
    "<<EOF timeout 5 sh",
    "<<EOF sh -s -- -c",
    "sh -s -- -c <<EOF",
    "<<EOF sh -s arg -c",
    "<<EOF bash -euo pipefail",
    "<<EOF sh -o pipefail",
    "bash -euo pipefail <<EOF",
    // Not scripts, but read as such on main too.
    "<<EOF xargs sh",
    "<<EOF command -v sh",
  ])("is a script after RUN %s", (run) => {
    expect(rulesOf(run)).toEqual(SCRIPT);
  });

  test.each([
    "<<EOF sh -ce 'cat'",
    "sh -ce 'cat' <<EOF",
    "<<EOF bash -ceu 'cat'",
    "<<EOF sh -c 'cat > f'",
    "sh -c 'cat > f' <<EOF",
    "<<EOF; echo hi",
    "<<EOF && echo hi",
    "<<EOF > /var/log/notes",
    "cat <<EOF > f",
    "<<EOF cat > f",
    "<<EOF tee f",
    "<<EOF python3",
    "<<EOF grep x",
    "<<EOF node",
    "<<EOF psql",
    "<<EOF xargs echo",
  ])("is data after RUN %s", (run) => {
    expect(rulesOf(run)).toEqual([]);
  });

  // The pipe in the header is still read.
  test.each(["<<EOF | sh", "<<EOF | cat > f"])(
    "is data after RUN %s, the stdin of an empty command",
    (run) => {
      expect(rulesOf(run)).toEqual(["use-pipefail"]);
    }
  );
});

describe("a heredoc on a descriptor", () => {
  test.each([
    "3<<EOF sh /dev/fd/3",
    "3<<EOF bash -euo pipefail /dev/fd/3",
    "3<<EOF sh -o pipefail /dev/fd/3",
    "echo /dev/fd/3 && 3<<EOF sh /dev/fd/3",
  ])("is a script after RUN %s", (run) => {
    expect(rulesOf(run)).toEqual(SCRIPT);
  });

  test.each(["3<<EOF sh", "3<<EOF sh -c /dev/fd/3", "3<<EOF cat /dev/fd/3"])(
    "is data after RUN %s",
    (run) => {
      expect(rulesOf(run)).toEqual([]);
    }
  );
});
