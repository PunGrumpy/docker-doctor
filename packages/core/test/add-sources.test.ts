import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const reports = (rule: string, args: string): boolean =>
  runDockerfileRules(
    parseDockerfile(`FROM alpine:3.20\nADD ${args}`),
    "Dockerfile",
    []
  ).some((finding) => finding.rule === `docker-doctor/${rule}`);

describe("prefer-copy-over-add with variables in a source", () => {
  test.each([
    `\${JAR_URL} /app.jar`,
    "$JAR_URL /app.jar",
    `"\${JAR_URL}" /app.jar`,
    `["\${JAR_URL}", "/app.jar"]`,
    `\${BASE}/app.txt /app.txt`,
    "rootfs-$ARCHIVE /",
    `rootfs.\${EXT} /`,
    `rootfs.\${EXT:-\${DEFAULT_EXT}} /`,
    `app.txt \${JAR_URL} /opt/`,
    `--unpack=false \${JAR_URL} /app.jar`,
  ])("ADD %s is clean, since COPY may not do the same", (args) => {
    expect(reports("prefer-copy-over-add", args)).toBe(false);
  });

  test.each([
    `app-\${VERSION}.txt /`,
    "app-$VERSION/app.jar /",
    "app.txt $DEST",
    `--unpack=false rootfs.\${EXT} /`,
  ])("ADD %s is reported, since COPY does the same", (args) => {
    expect(reports("prefer-copy-over-add", args)).toBe(true);
  });
});
