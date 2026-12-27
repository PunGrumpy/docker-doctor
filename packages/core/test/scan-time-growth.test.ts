import { describe, expect, test } from "bun:test";

import { readComposeIgnores } from "../src/parsers/compose-ignores";
import { overlayCompose } from "../src/parsers/compose-overlay";
import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { noSecretsInEnv } from "../src/rules/security";
import { runComposeFiles } from "../src/runners/compose-runner";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";
import { leastCpuMilliseconds } from "./cpu-time";

const COMPOSE = "compose.yaml";
const OVERRIDE = "compose.override.yaml";
const DOCKERFILE = "Dockerfile";

// Each input is read at a size and at four times that size. Linear work takes
// about 4 times as long, quadratic work about 16 times.
const GROWTH = 4;
const LIMIT = 8;
const TIMEOUT_MS = 120_000;

// A pause of the engine can outweigh the few milliseconds of a short input.
// Quadratic work is above the limit every time.
const ATTEMPTS = 3;

const repeat = (count: number, line: (index: number) => string): string =>
  Array.from({ length: count }, (_, index) => line(index)).join("");

const scan = (files: Record<string, string>, dockerfile?: string): void => {
  const dockerfiles = new Map(
    dockerfile === undefined
      ? []
      : [
          [
            DOCKERFILE,
            { instructions: parseDockerfile(dockerfile, DOCKERFILE) },
          ],
        ]
  );

  runComposeFiles(
    Object.entries(files).map(([file, content]) => ({
      compose: readComposeFile(content, file),
      file,
      locate: createComposeLocator(content),
    })),
    { dockerfiles }
  );
};

const locateEach = (
  content: string,
  count: number,
  path: (index: number) => (string | number)[]
): void => {
  const locate = createComposeLocator(content);

  for (let index = 0; index < count; index += 1) {
    expect(locate(path(index))).toBeDefined();
  }
};

// Prepares an input of a size, and returns the work whose time counts.
type Prepare = (size: number) => () => void;

const INPUTS: [name: string, size: number, prepare: Prepare][] = [
  [
    "the lines of findings in many documents",
    250,
    (size) => {
      const documents = repeat(
        size,
        (index) => `services:\n  s${index}:\n    image: a\n---\n`
      );

      return () => {
        locateEach(`${documents}x-a: 1\n`, size, (index) => [
          "services",
          `s${index}`,
          "image",
        ]);
      };
    },
  ],
  [
    "the lines of the items of a long list",
    1000,
    (size) => {
      const items = repeat(size, (index) => `      - /a${index}:/b${index}\n`);
      const content = `services:\n  web:\n    volumes:\n${items}`;

      return () => {
        locateEach(content, size, (index) => [
          "services",
          "web",
          "volumes",
          index,
        ]);
      };
    },
  ],
  [
    "the lines of the keys of a long list",
    500,
    (size) => {
      const items = repeat(size, (index) => `      - K${index}=v\n`);
      const content = `services:\n  web:\n    environment:\n${items}`;

      return () => {
        locateEach(content, size, (index) => [
          "services",
          "web",
          "environment",
          `K${index}`,
        ]);
      };
    },
  ],
  [
    "the merge of an override that resets a setting of many services",
    500,
    (size) => {
      const services = (config: string): string =>
        [
          "services:\n",
          repeat(size, (index) => `  s${index}: ${config}\n`),
        ].join("");

      const base = readComposeFile(services("{mem_limit: 1g}"), COMPOSE);

      const override = readComposeFile(
        services("{mem_limit: !reset null}"),
        OVERRIDE
      );

      return () => {
        overlayCompose(base, override);
      };
    },
  ],
  [
    "the merge of many documents over many services",
    500,
    (size) => {
      const services = repeat(size * 4, (index) => `  s${index}: {}\n`);

      const documents = repeat(
        size,
        (index) => `---\nservices: {web: {dns: [d${index}]}}\n`
      );

      return () => {
        readComposeFile(`services:\n${services}${documents}`, COMPOSE);
      };
    },
  ],
  [
    "a chain of services that extend each other",
    100,
    (size) => {
      const services = repeat(
        size,
        (index) => `  s${index + 1}: {extends: {service: s${index}}}\n`
      );

      return () => {
        scan({
          [COMPOSE]: `services:\n  s0: {image: nginx, cap_add: [ALL]}\n${services}`,
        });
      };
    },
  ],
  [
    "a long list of mounts",
    1500,
    (size) => {
      const items = repeat(
        size,
        (index) => `      - /etc/a${index}:/b${index}\n`
      );

      return () => {
        scan({
          [COMPOSE]: `services:\n  web:\n    image: nginx\n    volumes:\n${items}`,
        });
      };
    },
  ],
  [
    "a long list of secrets",
    1000,
    (size) => {
      const items = repeat(
        size,
        (index) => `      - DB_PASSWORD_${index}=abc${index}\n`
      );

      return () => {
        scan({
          [COMPOSE]: `services:\n  web:\n    image: nginx\n    environment:\n${items}`,
        });
      };
    },
  ],
  [
    "a base and an override with long lists",
    300,
    (size) => {
      const items = (name: string): string =>
        repeat(size, (index) => `      - /etc/${name}${index}:/${index}\n`);

      const base = `services:\n  web:\n    image: nginx\n    volumes:\n${items("a")}`;
      const override = `services:\n  web:\n    volumes:\n${items("b")}`;

      return () => {
        scan({ [COMPOSE]: base, [OVERRIDE]: override });
      };
    },
  ],
  [
    "an inline Dockerfile that many services share",
    1000,
    (size) => {
      const lines = repeat(
        size,
        (index) => `        ARG A${index}=${"b".repeat(60)}\n`
      );

      const services = repeat(size, (index) => `  s${index}: *app\n`);
      const text = `        FROM alpine:3.20\n${lines}        USER app\n`;
      const app = `  app: &app\n    build:\n      dockerfile_inline: |\n${text}`;

      return () => {
        scan({ [COMPOSE]: `services:\n${app}${services}` });
      };
    },
  ],
  [
    "an inline Dockerfile that each service builds with other arguments",
    1000,
    (size) => {
      const labels = repeat(size, (index) => `    LABEL l${index}=x\n`);
      const text = `    FROM alpine:3.20\n    ARG U\n${labels}    USER $$U\n`;

      const services = repeat(
        size,
        (index) =>
          `  s${index}: { build: { <<: *build, args: { U: u${index} } } }\n`
      );

      const yaml = `x-build: &build\n  dockerfile_inline: |\n${text}services:\n${services}`;

      return () => {
        readComposeIgnores(yaml);
        scan({ [COMPOSE]: yaml });
      };
    },
  ],
  [
    "a Dockerfile that each service builds with other arguments",
    250,
    (size) => {
      const labels = repeat(size * 40, (index) => `LABEL l${index}=x\n`);

      const services = repeat(
        size,
        (index) =>
          `  s${index}: { build: { context: ., args: { U: u${index} } } }\n`
      );

      return () => {
        scan(
          { [COMPOSE]: `services:\n${services}` },
          `FROM alpine:3.20\nARG U\n${labels}USER $U\n`
        );
      };
    },
  ],
  [
    "the fingerprints of many secrets in one instruction",
    300,
    (size) => {
      const pairs = repeat(size, (index) => ` DB_PASSWORD_${index}=a${index}`);
      const content = `FROM debian:12.1\nENV${pairs}\n`;

      const findings = noSecretsInEnv.check(
        parseDockerfile(content, DOCKERFILE),
        DOCKERFILE
      );

      expect(findings).toHaveLength(size);

      return () => {
        fingerprintDiagnostics(findings, { [DOCKERFILE]: content });
      };
    },
  ],
];

const measureGrowth = (size: number, prepare: Prepare): number => {
  let growth = Number.POSITIVE_INFINITY;

  for (let attempt = 0; attempt < ATTEMPTS && growth >= LIMIT; attempt += 1) {
    const short = leastCpuMilliseconds(prepare(size));
    const long = leastCpuMilliseconds(prepare(size * GROWTH));

    growth = Math.min(growth, long / short);
  }

  return growth;
};

describe("the time a scan takes grows with the length of the input", () => {
  test.each(INPUTS)(
    "%s",
    (_name, size, prepare) => {
      expect(measureGrowth(size, prepare)).toBeLessThan(LIMIT);
    },
    TIMEOUT_MS
  );
});
