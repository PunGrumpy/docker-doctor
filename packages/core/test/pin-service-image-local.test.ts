import { describe, expect, test } from "bun:test";

import { parseCompose, readComposeFile } from "../src/parsers/compose-parser";
import { pinServiceImage } from "../src/rules/compose";
import { runComposeFiles } from "../src/runners/compose-runner";

const FILE = "compose.yaml";

const composeSource = (file: string, service: string) => ({
  compose: readComposeFile(`services:\n${service}`, file),
  file,
});

const reported = (source: string) =>
  pinServiceImage
    .check(parseCompose(source, FILE), FILE)
    .map((diagnostic) => diagnostic.message);

const besideBuild = (built: string, used: string) =>
  reported(`services:
  web:
    build: .
    image: "${built}"
  worker:
    image: "${used}"
`);

const withPolicy = (policy: string) =>
  reported(`services:
  app:
    image: myapp
    pull_policy: "${policy}"
`);

const builtWithPolicy = (policy: string) =>
  reported(`services:
  web:
    build: .
    image: myapp
  worker:
    image: myapp
    pull_policy: ${policy}
`);

describe("pin-service-image and an image another service builds", () => {
  test.each([
    ["myapp", "myapp"],
    ["myapp", "myapp:latest"],
    ["myapp:latest", "myapp"],
    [`\${IMAGE:-myapp}`, "myapp"],
    ["myapp", `myapp:\${TAG:-latest}`],
  ])("skips a build of %s used as %s", (built, used) => {
    expect(besideBuild(built, used)).toHaveLength(0);
  });

  test.each([
    ["myapp", "other"],
    ["myapp:1.2.0", "myapp"],
    ["ghcr.io/acme/myapp", "myapp"],
  ])("reports a build of %s used as %s", (built, used) => {
    const messages = besideBuild(built, used);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Service 'worker'");
  });

  test("skips the image whichever service comes first", () => {
    expect(
      reported(`services:
  worker:
    image: myapp
  web:
    build: .
    image: myapp
`)
    ).toHaveLength(0);
  });

  test.each([
    ["build: null", "missing"],
    ["build: .", "always"],
    ["build: .", "daily"],
  ])("reports the image of a service with %s and %s", (build, policy) => {
    expect(
      reported(`services:
  web:
    ${build}
    image: myapp
    pull_policy: ${policy}
  worker:
    image: myapp
`)
    ).toHaveLength(1);
  });

  test.each([
    ["compose.yaml", "compose.override.yaml"],
    ["compose.override.yaml", "compose.yaml"],
  ])("skips a build in %s used in %s", (builder, user) => {
    const findings = runComposeFiles([
      composeSource(builder, "  web:\n    build: .\n    image: myapp\n"),
      composeSource(user, "  worker:\n    image: myapp\n"),
    ]);

    expect(
      (findings.get(user) ?? []).filter(
        ({ rule }) => rule === pinServiceImage.key
      )
    ).toEqual([]);
  });

  test.each([
    ["compose.yaml", "compose.override.yaml"],
    ["compose.override.yaml", "compose.yaml"],
  ])(
    "skips a service with its build in %s and its image in %s",
    (builder, user) => {
      const findings = runComposeFiles([
        composeSource(builder, "  web:\n    build: .\n"),
        composeSource(user, "  web:\n    image: myapp\n"),
      ]);

      expect(
        (findings.get(user) ?? []).filter(
          ({ rule }) => rule === pinServiceImage.key
        )
      ).toEqual([]);
    }
  );
});

const workerPolicy = (value: string) =>
  `  worker:\n    pull_policy: ${value}\n`;

const reportingFiles = (base: string, override: string) => {
  const findings = runComposeFiles([
    composeSource("compose.yaml", base),
    composeSource("compose.override.yaml", override),
  ]);

  return [...findings].flatMap(([file, diagnostics]) =>
    diagnostics.flatMap(({ rule }) =>
      rule === pinServiceImage.key ? [file] : []
    )
  );
};

describe("pin-service-image and a pull_policy in the other file", () => {
  const BUILT = "  web:\n    build: .\n    image: myapp\n";
  const IMAGE = "  worker:\n    image: myapp\n";

  test("reports an image the override pulls over the build", () => {
    expect(reportingFiles(`${BUILT}${IMAGE}`, workerPolicy("always"))).toEqual([
      "compose.yaml",
    ]);
    expect(reportingFiles(`${BUILT}${workerPolicy("always")}`, IMAGE)).toEqual([
      "compose.override.yaml",
    ]);
  });

  test("lets the override replace never", () => {
    expect(
      reportingFiles(`${IMAGE}    pull_policy: never\n`, workerPolicy("always"))
    ).toEqual(["compose.yaml"]);
  });

  test("skips an image that the other file says never to pull", () => {
    expect(reportingFiles(IMAGE, workerPolicy("never"))).toEqual([]);
    expect(reportingFiles(workerPolicy("never"), IMAGE)).toEqual([]);
  });
});

describe("pin-service-image and pull_policy", () => {
  test.each(["never", `\${POLICY:-never}`])("skips %s", (policy) => {
    expect(withPolicy(policy)).toHaveLength(0);
  });

  test.each(["always", "missing", "build"])("reports %s", (policy) => {
    expect(withPolicy(policy)).toHaveLength(1);
  });

  test.each(["always", "daily", "weekly", "every_12h", "refresh"])(
    "reports an image another service builds when %s pulls over it",
    (policy) => {
      expect(builtWithPolicy(policy)).toHaveLength(1);
    }
  );

  test.each(["missing", "if_not_present", "build", `\${POLICY}`])(
    "skips an image another service builds with %s",
    (policy) => {
      expect(builtWithPolicy(policy)).toHaveLength(0);
    }
  );
});
