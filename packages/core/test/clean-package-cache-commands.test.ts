import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { cleanPackageCache } from "../src/rules/image-size";

const findings = (run: string): string[] =>
  cleanPackageCache
    .check(parseDockerfile(`FROM base:1\nRUN ${run}\n`), "Dockerfile")
    .map(({ message }) => message);

// For each manager: a command that fills the cache, and ways to empty it.
const MANAGERS = [
  {
    cleanups: [
      "rm -rf /var/lib/apt/lists/*",
      "rm -rf /var/lib/apt",
      "rm -f -r /var/lib/apt/lists",
      "rm -rfv /var/lib/apt/l*",
      "find /var/lib/apt/lists -mindepth 1 -delete",
      "find /var/lib/apt/lists -type f -exec rm -f {} +",
      "find /var/lib/apt/lists -type f -execdir rm -f {} +",
      "apt-get distclean",
    ],
    fills: [
      "apt-get install -y curl",
      "apt-get -o Acquire::Retries=3 install -y curl",
      "apt-get upgrade -y",
      "apt full-upgrade -y",
      "apt-get build-dep -y nginx",
    ],
    mounts: ["/var/lib/apt", "/var/lib/apt/lists", "/var/lib"],
    name: "apt",
    partial: [
      "rm -rf /var/lib/apt/lists/partial",
      "rm -rf /var/cache/apt/archives",
      "apt-get clean",
      "find /var/lib -name '*.log' -delete",
      "find /var/lib/apt/lists -exec ls {} +",
      "echo rm -rf /var/lib/apt/lists",
    ],
  },
  {
    cleanups: [
      "rm -rf /var/cache/apk/*",
      "rm -f /var/cache/apk/*",
      "rm -rf /var/cache",
    ],
    fills: [
      "apk add curl",
      "apk -X https://example.com/main add curl",
      "apk --repository https://example.com/main add curl",
      "apk --update add curl",
      "apk upgrade",
      "apk update",
    ],
    mounts: ["/var/cache/apk", "/var/cache"],
    name: "apk",
    partial: ["rm -rf /var/cache/misc", "apk del curl"],
  },
  {
    cleanups: [
      "dnf clean all",
      "yum -y clean all",
      "rm -rf /var/cache/dnf",
      "rm -rf /var/cache/{dnf,yum}",
    ],
    fills: [
      "dnf install -y curl",
      "dnf --setopt install_weak_deps=False install -y curl",
      "dnf update -y",
      "dnf group install -y development",
      "yum groupinstall -y development",
      "microdnf upgrade -y",
    ],
    mounts: ["/var/cache/dnf", "/var/cache"],
    name: "dnf",
    partial: ["dnf clean packages", "dnf remove -y curl"],
  },
];

describe.each(MANAGERS)(
  "clean-package-cache for $name",
  ({ cleanups, fills, mounts, partial }) => {
    test.each(fills)("reports %s in every form of a RUN", (fill) => {
      expect(findings(fill)).toHaveLength(1);
      expect(findings(`sh -c '${fill}'`)).toHaveLength(1);
      expect(findings(JSON.stringify(["sh", "-c", fill]))).toHaveLength(1);
      expect(findings(JSON.stringify(fill.split(" ")))).toHaveLength(1);
    });

    test("does not report a command that is printed", () => {
      for (const fill of fills) {
        expect(findings(`echo "${fill}"`)).toEqual([]);
        expect(findings(JSON.stringify(["echo", fill]))).toEqual([]);
      }
    });

    test.each(cleanups)("takes %s behind the command, not before", (clean) => {
      for (const fill of fills) {
        expect(findings(`${fill} && ${clean}`)).toEqual([]);
        expect(findings(`bash -c "${fill} && ${clean}"`)).toEqual([]);
        expect(findings(`${clean} && ${fill}`)).toHaveLength(1);
      }
    });

    test.each(partial)("does not take %s for a cleanup", (command) => {
      expect(findings(`${fills[0]} && ${command}`)).toHaveLength(1);
    });

    test.each(mounts)("knows that a mount on %s is not in the layer", (dir) => {
      for (const type of ["cache", "tmpfs"]) {
        const mount = `--mount=type=${type},target=${dir}`;

        expect(findings(`${mount} ${fills[0]}`)).toEqual([]);
      }

      expect(
        findings(`--mount=type=bind,target=${dir},rw ${fills[0]}`)
      ).toHaveLength(1);
    });
  }
);

test("an apk without the network keeps nothing", () => {
  expect(
    findings(
      "apk add --no-cache -t .deps gcc && apk add --no-network $run && apk del .deps"
    )
  ).toEqual([]);
  expect(findings("apk --no-network add a && apk add b")).toHaveLength(1);
});

test("every apk add needs its own --no-cache", () => {
  expect(findings("apk add --no-cache curl && apk add git")).toHaveLength(1);
  expect(findings("apk update && apk add --no-cache curl")).toHaveLength(1);
  expect(findings("apk upgrade --no-cache && apk add --no-cache git")).toEqual(
    []
  );
});

test("a function may clean up in any order", () => {
  expect(
    findings(
      "clean() { rm -rf /var/lib/apt/lists/*; }; apt-get install -y curl; clean"
    )
  ).toEqual([]);
});

test("clean-package-cache reads 200,000 characters in linear time", () => {
  const start = performance.now();

  for (const run of [
    "apt-get install a;".repeat(11_000),
    "rm -rf /var/cache/{a,b};".repeat(8000),
    `dnf install a; rm -rf /var/cache/{${"a,".repeat(100_000)}}`,
    `rm -rf /var/lib/apt/lists/${"*a".repeat(100_000)}`,
  ]) {
    findings(run);
  }

  expect(performance.now() - start).toBeLessThan(4000);
});
