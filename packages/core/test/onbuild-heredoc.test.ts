import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { onbuildTriggerRules } from "../src/rules/security";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const BODY_URL = "https://example.com/hook/FAKE_PATH_TOKEN";

const triggerRuleKeys = new Set([...onbuildTriggerRules].map(({ key }) => key));

const report = (lines: string[]) =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []);

const rulesOnLine = (lines: string[], line: number) =>
  report(lines)
    .filter((diagnostic) => diagnostic.line === line)
    .map(({ rule }) => rule)
    .toSorted();

describe("an ONBUILD trigger with a heredoc keeps its body as data", () => {
  test("a URL in an ONBUILD ADD heredoc body is not a remote download", () => {
    const lines = [
      "FROM debian:12-slim",
      "ONBUILD ADD <<EOF /etc/app/config.yml",
      `endpoint: ${BODY_URL}`,
      "more: text",
      "EOF",
    ];

    const diagnostics = report(lines);

    expect(diagnostics.map(({ rule }) => rule)).not.toContain(
      "docker-doctor/no-add-remote"
    );
    expect(JSON.stringify(diagnostics)).not.toContain("FAKE_PATH_TOKEN");
    expect(JSON.stringify(diagnostics)).not.toContain("more: text");
  });

  test("a remote ONBUILD ADD without a heredoc is still reported", () => {
    expect(
      rulesOnLine(
        ["FROM debian:12-slim", "ONBUILD ADD https://example.com/a.tar.gz /a"],
        2
      )
    ).toContain("docker-doctor/no-add-remote");
  });

  test("an ONBUILD RUN heredoc is judged like a RUN heredoc", () => {
    const body = ["apt-get update", "apt-get install -y curl", "EOF"];

    // Only these rules see triggers, so compare the plain RUN on them alone.
    const plain = rulesOnLine(
      ["FROM debian:12-slim", "RUN --network=host <<EOF", ...body, "USER app"],
      2
    ).filter((rule) => triggerRuleKeys.has(rule));

    const triggered = rulesOnLine(
      [
        "FROM debian:12-slim",
        "ONBUILD RUN --network=host <<EOF",
        ...body,
        "USER app",
      ],
      2
    );

    expect(plain).toEqual(["docker-doctor/no-unsafe-build-features"]);
    expect(triggered).toEqual(plain);
  });

  test("--from= text in an ONBUILD COPY heredoc body is not a stage image", () => {
    expect(
      rulesOnLine(
        [
          "FROM debian:12-slim",
          "ONBUILD COPY <<EOF /x",
          "--from=alpine:latest",
          "EOF",
        ],
        2
      )
    ).not.toContain("docker-doctor/pin-image-version");
  });

  test("ONBUILD triggers without a heredoc keep their findings", () => {
    const findings = report([
      "FROM debian:12-slim",
      "ONBUILD RUN --network=host apt-get update",
      "ONBUILD ADD https://example.com/a.tar.gz /a",
      "ONBUILD ENV API_TOKEN=FAKEtoken",
      "USER app",
    ]).map(({ line, rule }) => `${line} ${rule}`);

    expect(findings.toSorted()).toEqual([
      "1 docker-doctor/require-labels",
      "2 docker-doctor/no-unsafe-build-features",
      "3 docker-doctor/no-add-remote",
      "4 docker-doctor/no-secrets-in-env",
    ]);
  });
});
