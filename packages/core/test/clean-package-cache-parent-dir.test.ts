import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { cleanPackageCache } from "../src/rules/image-size";
import { cpuNow } from "./cpu-time";

const APT_INSTALL = "apt-get update && apt-get install -y curl";

const run = (command: string) =>
  cleanPackageCache.check(
    parseDockerfile(`FROM debian:12-slim\nRUN ${command}`),
    "Dockerfile"
  );

describe("clean-package-cache on a removed parent directory", () => {
  test.each([
    `${APT_INSTALL} && rm -rf /var/lib/apt/*`,
    `${APT_INSTALL} && rm -rf /var/lib/apt`,
    `${APT_INSTALL} && rm -rf /var/lib/apt/`,
    `${APT_INSTALL} && rm -rf "/var/lib/apt"/*`,
    `${APT_INSTALL} && rm -rf /tmp/* /var/lib/apt/*`,
    `${APT_INSTALL} && rm -rf /var/lib/*`,
    `${APT_INSTALL} && rm -rf /var/*`,
    `${APT_INSTALL} && rm -rf /var/lib/apt/lists/*`,
    `(${APT_INSTALL} && rm -rf /var/lib/apt/*)`,
    `<<EOF\n${APT_INSTALL}\nrm -rf /var/lib/apt/*\nEOF`,
    `${APT_INSTALL} && rm -rf /tmp/$(uname -m) /var/lib/apt/*`,
    "apk add curl && rm -rf /var/cache/*",
    "dnf install -y httpd && rm -rf /var/cache/*",
  ])("accepts a removal that takes the cache with it: %s", (command) => {
    expect(run(command)).toEqual([]);
  });

  test.each([
    `${APT_INSTALL} && rm -rf /var/lib/dpkg`,
    `${APT_INSTALL} && rm -rf /var/lib/ap`,
    `${APT_INSTALL} && rm -rf /var/cache/apt/*`,
    `${APT_INSTALL} && rm -f /var/lib/apt/*`,
    `${APT_INSTALL} && rm -rf ""`,
    `${APT_INSTALL} && rm -rf '/var/lib/apt/*'`,
    `${APT_INSTALL} && rm -rf /var/lib/{apt,x}`,
    `<<EOF\n${APT_INSTALL}\nrm -rf /tmp/build\ncd /\nEOF`,
    "<<EOF\napk add curl\nrm -rf /tmp/build\nchown app /var\nEOF",
    `${APT_INSTALL} && echo "rm -rf /var/lib/apt/*"`,
    "dnf install -y httpd && rm -rf /var/lib/*",
  ])("reports a removal that leaves the cache: %s", (command) => {
    expect(run(command)).toHaveLength(1);
  });

  test.each([
    ["slashes", `rm -rf /var${"/".repeat(200_000)}x`],
    ["operands", `rm -rf ${"/a/* ".repeat(40_000)}`],
  ])("checks a 200,000 character line of %s in linear time", (_, removal) => {
    const start = cpuNow();

    expect(run(`${APT_INSTALL} && ${removal}`)).toHaveLength(1);
    // The bound is loose because CI runners are slow. A quadratic scan of a
    // line this long takes several seconds.
    expect(cpuNow() - start).toBeLessThan(1000);
  });
});
