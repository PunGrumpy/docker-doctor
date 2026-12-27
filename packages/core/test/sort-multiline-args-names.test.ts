import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { sortMultilineArgs } from "../src/rules/best-practices";
import { cpuNow } from "./cpu-time";

const reports = (run: readonly string[]): boolean =>
  sortMultilineArgs.check(
    parseDockerfile(["FROM debian:12-slim", ...run].join("\n")),
    "Dockerfile"
  ).length > 0;

const APT = "RUN apt-get install -y --no-install-recommends";
const CLEANUP = "  && rm -rf /var/lib/apt/lists/*";

describe("sort-multiline-args asks only when the packages span lines", () => {
  test.each([
    {
      name: "all packages on the install line",
      run: [`${APT} git curl \\`, CLEANUP],
    },
    {
      name: "all packages on one continued line",
      run: [`${APT} \\`, "  git curl \\", CLEANUP],
    },
    {
      name: "a second list that is sorted",
      run: [
        `${APT} gnupg curl \\`,
        "  && apt-get install -y \\",
        "    build-essential \\",
        "    nodejs",
      ],
    },
    {
      name: "a second sorted list that ends in a redirect",
      run: [
        `${APT} curl \\`,
        "  && apt-get install -y \\",
        "    gcc \\",
        "    make 2>&1 | tee log",
      ],
    },
    {
      name: "a sorted list that ends in &>",
      run: [`${APT} \\`, "  gcc \\", "  make &>/dev/null"],
    },
    {
      name: "a commented list in a heredoc",
      run: [
        "RUN <<EOF",
        "apt-get install -y curl",
        "# apt-get install -y \\",
        "#   make \\",
        "#   gcc",
        "EOF",
      ],
    },
    {
      name: "a heredoc command on one line",
      run: ["RUN <<EOF", "apt-get install -y git curl", "echo \\", "ok", "EOF"],
    },
  ])("$name is clean", ({ run }) => {
    expect(reports(run)).toBe(false);
  });

  test.each([
    {
      name: "a list that starts on the install line",
      run: [`${APT} git \\`, "  curl \\", CLEANUP],
    },
    {
      name: "a second list in the same RUN",
      run: [
        `${APT} gnupg curl \\`,
        "  && curl -fsSL https://example.com/setup | bash - \\",
        "  && apt-get install -y \\",
        "    nodejs \\",
        "    build-essential",
      ],
    },
    {
      name: "a list in a later heredoc command",
      run: [
        "RUN <<EOF",
        "apt-get install -y curl",
        "apt-get install -y tmux \\",
        "  git",
        "EOF",
      ],
    },
    {
      name: "a list after a comment that ends in a backslash",
      run: [
        "RUN <<EOF",
        "# tools \\",
        "apt-get install -y git \\",
        "  curl",
        "EOF",
      ],
    },
    {
      name: "a list that wraps after two packages",
      run: [`${APT} \\`, "  git curl \\", "  tmux \\", CLEANUP],
    },
  ])("$name is reported", ({ run }) => {
    expect(reports(run)).toBe(true);
  });
});

describe("sort-multiline-args compares package names without versions", () => {
  test.each([
    {
      command: "apt-get install -y",
      packages: ["python3=3.11.*", "python3-pip=23.*"],
    },
    { command: "apt-get install -y", packages: ["curl=2", "curl=1"] },
    { command: "apk add", packages: ["nodejs~20", "nodejs-current", "npm"] },
    { command: "apk add", packages: ["nodejs>18", "nodejs-current", "npm"] },
    { command: "apk add", packages: ["nodejs<21", "nodejs-current", "npm"] },
    { command: "apk add", packages: ["curl", "'nodejs>18'", '"npm"'] },
  ])("$command $packages is clean", ({ command, packages }) => {
    expect(reports([`RUN ${command} \\`, packages.join(" \\\n")])).toBe(false);
  });

  test.each([
    {
      command: "apt-get install -y",
      packages: ["python3-pip=23.*", "python3=3.11.*"],
    },
    {
      command: "apt-get install -y",
      packages: [`php"\${PHP}"-fpm`, `php"\${PHP}"-cli`],
    },
    { command: "apk add", packages: ["npm", "nodejs~20"] },
    { command: "apk add", packages: ["npm", "nodejs>18"] },
    { command: "apk add", packages: ["npm", "'nodejs>18'"] },
  ])("$command $packages is reported", ({ command, packages }) => {
    expect(reports([`RUN ${command} \\`, packages.join(" \\\n")])).toBe(true);
  });
});

describe("sort-multiline-args reads a list up to a template tag", () => {
  test.each([
    [
      "a condition below a package",
      [
        "RUN yum -y install deltarpm \\",
        '{% elif item.image in ["centos:8"] %}',
      ],
    ],
    [
      "a list of packages from a variable",
      [`${APT} \\`, "  git \\", "  {{ packages }} \\", "  curl"],
    ],
    [
      "a version inside a name",
      [`${APT} \\`, "  python{{ version }}-dev \\", "  curl"],
    ],
    ["a comment", [`${APT} \\`, "  git \\", "  {# editors #} \\", "  curl"]],
  ])("and %s is clean", (_name, run) => {
    expect(reports(run)).toBe(false);
  });

  test("and reports the packages in front of it", () => {
    const run = [`${APT} \\`, "  git \\", "  curl \\", "  {{ packages }}"];

    expect(reports(run)).toBe(true);
  });
});

test("a backslash with no space before it is not part of a name", () => {
  expect(reports([`${APT} \\`, "  python3\\", "  python3-pip"])).toBe(false);
});

test("sort-multiline-args reads 200,000 characters of installs in linear time", () => {
  const start = cpuNow();

  reports([`RUN ${"apt-get install \\\n".repeat(11_000)}curl`]);
  reports([`RUN ${"apk add b;".repeat(20_000)}`]);
  reports([`${APT} curl && printf x ${"--apt-get ".repeat(20_000)}`]);

  expect(cpuNow() - start).toBeLessThan(1000);
});

test("sort-multiline-args reads a manager's name in 40,000 options in linear time", () => {
  const start = cpuNow();

  reports([`RUN x yum${" -,yum".repeat(40_000)}`]);
  reports([`RUN x apk${" -,apk".repeat(40_000)}`]);

  expect(cpuNow() - start).toBeLessThan(1000);
});

test("sort-multiline-args reads a 200,000 character list in linear time", () => {
  const run = [`${APT} \\`, `${"curl=1 \\\n".repeat(22_000)}curl`];

  const start = cpuNow();
  const reported = reports(run);
  const elapsed = cpuNow() - start;

  expect(reported).toBe(false);
  expect(elapsed).toBeLessThan(1000);
});

describe("sort-multiline-args reads the install command of each manager", () => {
  const MANAGERS = [
    "apt install -y",
    "apt-get install -t bookworm-backports -y",
    "apt-get -o Acquire::Retries=3 install",
    "apk --no-cache add --virtual .z-deps",
    "apk add -t .z-deps",
    "dnf install -y --enablerepo powertools",
    "dnf5 --setopt install_weak_deps=False install",
    "microdnf install -y",
    "yum install -y --disablerepo zzz",
  ];

  test.each(MANAGERS)("%s", (command) => {
    expect(reports([`RUN ${command} \\`, "  curl \\", "  git"])).toBe(false);
    expect(reports([`RUN ${command} \\`, "  git \\", "  curl"])).toBe(true);
  });

  test.each(["$PACKAGES", `\${PACKAGES}`, "$(cat list.txt)", "`cat a | b`"])(
    "and does not know the names of %s",
    (names) => {
      expect(
        reports([`${APT} \\`, "  curl \\", "  git \\", `  ${names}`])
      ).toBe(false);
      expect(
        reports([`${APT} \\`, `  ${names} \\`, "  git \\", "  curl"])
      ).toBe(true);
    }
  );

  test("but compares the names that share a variable", () => {
    expect(reports([`${APT} \\`, "  $PHP-fpm \\", "  $PHP-cli"])).toBe(true);
    expect(reports([`${APT} \\`, "  $PHP-cli \\", "  $PHP-fpm"])).toBe(false);
  });
});
