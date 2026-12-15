import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { pinImageVersion } from "../src/rules/security";

const DIGEST = "0123456789abcdef".repeat(4);

const checkPin = (dockerfile: string) =>
  pinImageVersion.check(parseDockerfile(dockerfile), "Dockerfile");

describe("pin-image-version with COPY --from", () => {
  test("reports an image with the latest tag at the COPY line", () => {
    const diagnostics = checkPin(
      "FROM alpine:3.20\nCOPY --from=nginx:latest /a /b\n"
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      line: 2,
      message:
        "COPY takes files from image 'nginx:latest', which uses the mutable 'latest' tag. This makes builds non-deterministic.",
      severity: "warning",
    });
  });

  test.each([
    "COPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/",
    "COPY --link --from=nginx:latest /a /b",
    'COPY --from="nginx:latest" /a /b',
    "copy --from=nginx:latest /a /b",
  ])("reports %s", (copy) => {
    expect(checkPin(`FROM alpine:3.20\n${copy}\n`)).toHaveLength(1);
  });

  test.each([
    `COPY --from=nginx:latest@sha256:${DIGEST} /a /b`,
    "COPY --from=nginx:1.27 /a /b",
    "COPY --from=builder /a /b",
    "COPY --from=0 /a /b",
    "COPY --from=nginx /a /b",
    "COPY nginx:latest /b",
    "RUN --mount=type=bind,from=nginx:latest,target=/x true",
    "ADD --from=nginx:latest /a /b",
  ])("accepts %s", (instruction) => {
    expect(checkPin(`FROM alpine:3.20\n${instruction}\n`)).toHaveLength(0);
  });

  test("does not apply a build argument default, which COPY --from ignores", () => {
    expect(
      checkPin(
        `ARG TAG=latest\nFROM alpine:3.20\nCOPY --from=nginx:\${TAG} /a /b\n`
      )
    ).toHaveLength(0);
  });

  test("reports each COPY from the same image", () => {
    const diagnostics = checkPin(
      "FROM alpine:3.20\nCOPY --from=nginx:latest /a /b\nCOPY --from=nginx:latest /c /d\n"
    );

    expect(diagnostics.map(({ line }) => line)).toEqual([2, 3]);
  });
});
