import { expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";

const RULE = "docker-doctor/no-weakened-confinement";

const reported = (base: string, override: string): number =>
  [
    ...runComposeFiles(
      Object.entries({
        "compose.override.yaml": override,
        "compose.yaml": base,
      }).map(([file, device]) => {
        const content = `services:
  app:
    image: acme/app:1.4.2
    devices: [${JSON.stringify(device)}]
`;

        return {
          compose: readComposeFile(content, file),
          file,
          locate: createComposeLocator(content),
        };
      })
    ).values(),
  ]
    .flat()
    .filter(({ rule }) => rule === RULE).length;

const DISK = `\${DISK:-/dev/sda}:/dev/one`;

test("two devices with one default and two paths are both reported", () => {
  expect(reported(DISK, `\${DISK:-/dev/sda}:/dev/two`)).toBe(2);
  expect(reported(DISK, DISK)).toBe(1);
  expect(
    reported(
      `\${A:-\${B:-/dev/sda:/dev/one}}`,
      `\${A:-\${B:-/dev/sda:/dev/two}}`
    )
  ).toBe(2);
});

// The colon in the default can move the path, so the base one stays.
test("a device with a default is not replaced by one without", () => {
  expect(reported(DISK, "/dev/null:/dev/one")).toBe(1);
});
