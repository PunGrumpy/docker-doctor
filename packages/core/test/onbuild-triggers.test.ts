import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const findings = (content: string) =>
  runDockerfileRules(parseDockerfile(content), "Dockerfile", [])
    .map(({ line, rule }) => `${line} ${rule}`)
    .toSorted();

const rulesOnLine = (content: string, line: number) =>
  findings(content)
    .filter((finding) => finding.startsWith(`${line} `))
    .map((finding) => finding.slice(`${line} `.length));

const reportsRoot = (content: string) =>
  findings(content).some((finding) =>
    finding.endsWith(" docker-doctor/no-root-user")
  );

describe("ONBUILD triggers", () => {
  test("reports a literal secret in an ONBUILD ENV", () => {
    expect(
      rulesOnLine(
        "FROM alpine:3.20\nONBUILD ENV API_TOKEN=s3cr3t-value-123\nUSER app",
        2
      )
    ).toEqual(["docker-doctor/no-secrets-in-env"]);
  });

  test("reports a literal secret in an ONBUILD ARG", () => {
    expect(
      rulesOnLine("FROM alpine:3.20\nonbuild arg API_KEY=abc123\nUSER app", 2)
    ).toEqual(["docker-doctor/no-secrets-in-env"]);
  });

  test("reports a remote ONBUILD ADD without a checksum", () => {
    expect(
      rulesOnLine(
        "FROM alpine:3.20\nONBUILD ADD https://example.com/tool.tgz /opt/\nUSER app",
        2
      )
    ).toContain("docker-doctor/no-add-remote");
  });

  test("accepts a remote ONBUILD ADD with a checksum", () => {
    expect(
      rulesOnLine(
        "FROM alpine:3.20\nONBUILD ADD --checksum=sha256:abc https://example.com/tool.tgz /opt/\nUSER app",
        2
      )
    ).not.toContain("docker-doctor/no-add-remote");
  });

  test("reports an unsafe flag on an ONBUILD RUN", () => {
    expect(
      rulesOnLine(
        "FROM alpine:3.20\nONBUILD RUN --network=host make\nUSER app",
        2
      )
    ).toContain("docker-doctor/no-unsafe-build-features");
  });

  test("an ONBUILD USER root does not change no-root-user", () => {
    expect(reportsRoot("FROM alpine:3.20\nUSER app\nONBUILD USER root")).toBe(
      false
    );
    expect(reportsRoot("FROM alpine:3.20\nONBUILD USER app")).toBe(true);
  });

  test("a trigger reaches only the rules that check its content", () => {
    const content =
      "FROM alpine:3.20\nUSER app\nONBUILD ADD https://example.com/a.tgz /opt/\nONBUILD COPY . /src\nONBUILD WORKDIR relative\nONBUILD CMD npm start";

    expect(findings(content)).toEqual(
      [
        ...findings("FROM alpine:3.20\nUSER app\nONBUILD COPY . /src"),
        "3 docker-doctor/no-add-remote",
      ].toSorted()
    );
  });
});
