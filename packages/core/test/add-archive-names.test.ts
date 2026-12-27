import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { preferCopyOverAdd } from "../src/rules/best-practices";

const count = (source: string): number =>
  preferCopyOverAdd.check(
    parseDockerfile(`FROM debian:12-slim\nADD ${source} /opt/\n`),
    "Dockerfile"
  ).length;

test.each([
  "rootfs.tar",
  "rootfs.tb2",
  "rootfs.tz2",
  "rootfs.taz",
  "ROOTFS.TB2",
  "rootfs.tar.*",
  "rootfs.tar*",
  "rootfs.tar.[gx]z",
  "rootfs.t?z",
  "dist/*.tar.gz",
  "dist/app-*.tar.*",
])("ADD %s may unpack an archive", (source) => {
  expect(count(source)).toBe(0);
  expect(count(`--unpack=false ${source}`)).toBe(1);
});

test.each(["*", "conf.*", "*.json", "rootfs.tar.d/*", "app.t.txt", "a.zip"])(
  "ADD %s is a plain copy",
  (source) => {
    expect(count(source)).toBe(1);
  }
);
