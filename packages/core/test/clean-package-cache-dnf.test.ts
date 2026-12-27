import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { cleanPackageCache } from "../src/rules/image-size";
import { cpuNow } from "./cpu-time";

const check = (...lines: string[]) =>
  cleanPackageCache.check(parseDockerfile(lines.join("\n")), "Dockerfile");

const run = (command: string) => check("FROM fedora:43", `RUN ${command}`);

const LONG_BRACE_LIST = `/${"a".repeat(62)}{${"a,".repeat(64)}}${"b".repeat(60)} `;

describe("clean-package-cache on dnf, yum and microdnf", () => {
  test.each([
    ["dnf install -y httpd", "dnf"],
    ["yum install -y httpd", "yum"],
    ["microdnf install -y httpd", "microdnf"],
    ["dnf5 install -y httpd", "dnf5"],
    ["dnf -y install httpd", "dnf"],
    ["/usr/bin/dnf install -y httpd", "dnf"],
    ["dnf install -y httpd && dnf clean packages", "dnf"],
    ["dnf install -y httpd && echo 'dnf clean all'", "dnf"],
    ["dnf clean all && dnf install -y httpd", "dnf"],
    ["rm -rf /var/cache/dnf && dnf install -y httpd", "dnf"],
    ["dnf install -y a && dnf clean all && yum install -y b", "yum"],
    ["dnf install -y httpd && rm -rf /var/cache/apk", "dnf"],
    ["dnf install -y httpd && rm -rf /var/cache/{apt,apk}", "dnf"],
    ["dnf install -y httpd && rm -rf '/var/cache/{dnf,yum}'", "dnf"],
    ["dnf --setopt='tsflags=nodocs' install -y httpd", "dnf"],
    ['yum --enablerepo="epel" install -y httpd', "yum"],
    ["<<EOF\ndnf install -y httpd\nrm -rf /tmp/build\ncd /\nEOF", "dnf"],
    ["--mount=type=cache,target=/var/cache/apt dnf install -y x", "dnf"],
  ])("reports once and names the command: %s", (command, manager) => {
    expect(
      run(command).map(({ line, message }) => ({ line, message }))
    ).toEqual([
      {
        line: 2,
        message: `Running '${manager} install' without '${manager} clean all' afterwards. This keeps package metadata, and any cached packages, inside the image layer.`,
      },
    ]);
  });

  test.each([
    "dnf install -y httpd && dnf clean all",
    "yum install -y httpd && yum clean all",
    "microdnf install -y httpd && microdnf clean all",
    "dnf install -y httpd && dnf -y clean all",
    "dnf install -y httpd && dnf clean -y all",
    "yum install -y httpd && dnf clean all",
    "dnf install -y httpd && rm -rf /var/cache/{dnf,yum}",
    "dnf install -y httpd && rm -rf /var/{cache,log}/*",
    "dnf install -y httpd && rm -rf /var/cache/{dnf,yum}*",
    "dnf install -y httpd && rm -rf /var/cache/{dnf*,yum*}",
    "(dnf install -y httpd && rm -rf /var/cache/*)",
    "(dnf install -y httpd && rm -rf /var/{log,cache}/*)",
    "dnf install -y httpd && rm -rf /var/{log,cache}; true",
    'dnf install -y httpd && echo "use {a,b}" && rm -rf /var/cache/dnf',
    "dnf install -y httpd && rm -rf /tmp/$(uname -m) /var/cache/*",
    "<<EOF\ndnf install -y httpd\ndnf \\\n  clean all\nEOF",
    "dnf install -y a && dnf install -y b && dnf clean all",
    "(dnf install -y httpd && dnf clean all)",
    "yum install --installroot /mnt -y bash; yum --installroot /mnt clean all",
    "dnf install -y httpd && rm -rf /var/cache/dnf",
    "dnf install -y httpd && rm -rf /var/cache/dnf/*",
    "dnf install -y httpd && rm -rf /var/cache/yum",
    "dnf install -y httpd && rm -rf /var/cache/libdnf5",
    "--mount=type=cache,target=/var/cache/dnf dnf install -y httpd",
    "--mount=type=cache,target=/var/cache dnf install -y httpd",
    "--mount=type=cache,target=/var/cache/libdnf5 dnf install -y httpd",
    "<<EOF\ndnf install -y httpd\ndnf clean all\nEOF",
  ])("accepts an install that leaves no cache: %s", (command) => {
    expect(run(command)).toEqual([]);
  });

  test.each([
    'echo "dnf install"',
    "apt-get install -y dnf && rm -rf /var/lib/apt/lists/*",
    "dnf install-n httpd",
  ])("does not take this for an install: %s", (command) => {
    expect(run(command)).toEqual([]);
  });

  test("only the stage that ships is reported", () => {
    expect(
      check(
        "FROM fedora:43 AS build",
        "RUN dnf install -y gcc",
        "FROM fedora:43",
        "RUN dnf install -y httpd",
        "COPY --from=build /app /app"
      ).map(({ line }) => line)
    ).toEqual([4]);
  });

  test("a dnf install in a discarded builder stage is not reported", () => {
    expect(
      check(
        "FROM fedora:43 AS build",
        "RUN dnf install -y gcc",
        "FROM fedora:43",
        "COPY --from=build /app /app"
      )
    ).toEqual([]);
  });

  test.each([
    ["installs", "dnf install ".repeat(17_000)],
    ["options", `dnf ${"--x ".repeat(50_000)}`],
    ["commands", `dnf install ${"dnf ".repeat(50_000)}`],
    ["cleanups", `dnf install dnf ${"clean --x ".repeat(20_000)}`],
    ["braces", `dnf install ${"{a,".repeat(66_000)}`],
    ["brace lists", `dnf install ${"/a/{b,c} ".repeat(22_000)}`],
    ["long brace lists", `dnf install rm -rf ${LONG_BRACE_LIST.repeat(770)}`],
    ["quotes", `dnf ${"-'x' ".repeat(40_000)}`],
    ["spaces", `dnf install dnf clean${" ".repeat(200_000)}x`],
  ])("checks a 200,000 character line of %s in linear time", (_, command) => {
    const start = cpuNow();
    run(command);

    // The bound is loose because CI runners are slow. A quadratic scan of a
    // line this long takes several seconds.
    expect(cpuNow() - start).toBeLessThan(1000);
  });
});
