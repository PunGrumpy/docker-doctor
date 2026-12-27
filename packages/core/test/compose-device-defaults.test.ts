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

test("devices with a default merge by their path in the container", () => {
  const disk = `\${DISK:-/dev/sda}:/dev/one`;

  expect(reported(disk, `\${DISK:-/dev/sda}:/dev/two`)).toBe(2);
  expect(reported(disk, "/dev/null:/dev/one")).toBe(
    reported("/dev/sda:/dev/one", "/dev/null:/dev/one")
  );
});
