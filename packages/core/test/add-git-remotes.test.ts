import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const isReported = (source: string): boolean =>
  runDockerfileRules(
    parseDockerfile(`FROM alpine:3.20\nADD ${source} /d/\n`),
    "Dockerfile",
    []
  ).some(({ rule }) => rule === "docker-doctor/no-add-remote");

const COMMIT = "eb6279e0ad8a10003718656c6867539bd9426ad8";

const REPOSITORIES = [
  "ssh://git@github.com/moby/buildkit.git",
  "ssh://git@example.com:2222/team/app",
  "SSH://example.com/app",
  "git://example.com/app.git",
  "Git://example.com/app",
  "git@github.com:moby/buildkit.git",
  "deploy@git.example.com:team/app.git",
  "org-123_bot@host:app",
  "https://github.com/moby/buildkit.git",
  "http://example.com/app.git",
  "HTTPS://github.com/moby/buildkit.git",
  "Http://example.com/a/b.git",
];

describe("no-add-remote with a Git repository", () => {
  describe.each(REPOSITORIES)("at %s", (repository) => {
    test("reports one that names no commit", () => {
      const accepted = [
        "",
        "#main",
        "#v1.0:docs",
        "?tag=v1",
        "?branch=a#:b",
      ].filter((end) => !isReported(repository + end));

      expect(accepted).toEqual([]);
    });

    test("accepts one that names its commit", () => {
      const reported = [
        `${repository}#${COMMIT}`,
        `${repository}#${COMMIT}:docs`,
        `${repository}?tag=v1&checksum=${COMMIT}`,
        `--checksum=${COMMIT} ${repository}#v1`,
      ].filter(isReported);

      expect(reported).toEqual([]);
    });
  });

  test.each([
    "github.com/moby/buildkit.git",
    "./ssh://a",
    "a/git@host:b",
    "HTTPS://example.com/a.tgz",
    "ftp://example.com/app.git",
    "s3://bucket/app",
    "git@host",
    "a.b@host:c",
    "user@host/path:c",
    "sshd.conf",
    "git",
  ])("accepts %s, which Docker does not fetch", (source) => {
    expect(isReported(source)).toBe(false);
  });
});
