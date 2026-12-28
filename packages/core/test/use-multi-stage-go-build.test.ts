import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { useMultiStage } from "../src/rules/performance";

const check = (...lines: string[]) =>
  useMultiStage.check(
    parseDockerfile(["FROM golang:1.24", ...lines].join("\n")),
    "Dockerfile"
  );

describe("use-multi-stage: go build", () => {
  test.each([
    "go build -o /app ./cmd/app",
    "go build",
    "CGO_ENABLED=0 GOOS=linux go build",
    'GOFLAGS="-mod=mod -x" go build ./...',
    "cd /src && go build ./cmd/app",
    "(cd /src && go build ./cmd/app)",
    "--mount=type=cache,target=/root/.cache/go-build go build -o /app .",
    "<<EOF\nset -e\ngo build -o /app .\nEOF",
    "<<EOF\n# don't strip\ngo build -o /app .\nEOF",
    "env CGO_ENABLED=0 go build .",
    "for cmd in api worker; do go build ./cmd/$cmd; done",
    '["go", "build", "-o", "/app", "."]',
    "/usr/bin/make install",
    "/bin/make install",
    "/sbin/make install",
    "/usr/sbin/make install",
    "/usr/local/bin/go build .",
    "/usr/local/sbin/cmake .",
    String.raw`printf %s foo\ #tag && cargo build --release`,
    `echo \${LABEL:- #} && cargo build --release`,
  ])("one stage with RUN %s is reported", (run) => {
    expect(check(`RUN ${run}`)).toHaveLength(1);
  });

  test.each([
    'echo "go build"',
    "echo go build",
    "go mod download",
    "go version",
    "go buildinfo",
    "apk add go build-base",
    "./go build",
    "./make",
    "/app/make build",
    "/usr/bin/tools/make build",
    "/opt/bin/make build",
    "./scripts/make build",
    "../bin/cmake .",
  ])("one stage with RUN %s is not reported", (run) => {
    expect(check(`RUN ${run}`)).toHaveLength(0);
  });

  test("two stages with go build are not reported", () => {
    expect(
      check(
        "RUN go build -o /app ./cmd/app",
        "FROM gcr.io/distroless/static",
        "COPY --from=0 /app /app"
      )
    ).toHaveLength(0);
  });
});
