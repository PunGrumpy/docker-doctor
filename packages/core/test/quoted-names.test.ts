import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { parseDockerfileDirectives } from "../src/parsers/dockerfile-directives";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runComposeFiles } from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

type Files = Record<string, string>;

const COMPOSE = "compose.yaml";
const DOCKERFILE = "Dockerfile";

const messagesOf = (files: Files): string[] => {
  const { [COMPOSE]: yaml, [DOCKERFILE]: content = "" } = files;

  const dockerfile = {
    directives: parseDockerfileDirectives(content),
    instructions: parseDockerfile(content),
  };

  const found =
    yaml === undefined
      ? runDockerfileRules(
          dockerfile.instructions,
          DOCKERFILE,
          [DOCKERFILE],
          undefined,
          undefined,
          dockerfile.directives
        )
      : [
          ...runComposeFiles(
            [
              {
                compose: readComposeFile(yaml, COMPOSE),
                file: COMPOSE,
                locate: createComposeLocator(yaml),
              },
            ],
            {
              dockerfiles:
                content === ""
                  ? new Map()
                  : new Map([[DOCKERFILE, dockerfile]]),
            }
          ).values(),
        ].flat();

  return found.map(({ message }) => message);
};

const inDockerfile = (content: string) => ({ [DOCKERFILE]: content });

const inService = (setting: string, rest = "") => ({
  [COMPOSE]: `services:\n  web:\n    ${setting}\n${rest}`,
});

type Place = readonly [
  place: string,
  write: (text: string) => Files,
  said: (text: string) => string,
];

const NAMES = [
  "auth",
  "auth-service",
  "token-service",
  "password-reset",
  "credentials-api",
  "secret-manager",
  "db_password",
  "api_token",
  "jwt-secret",
  "vault",
  "key-server",
];

// A person finds the line by the name in the message.
const NAME_PLACES: readonly Place[] = [
  [
    "a service",
    (name) => ({
      [COMPOSE]: `services:\n  ${name}: {image: "a:1", privileged: true}\n`,
    }),
    (name) => `Service '${name}' runs in privileged mode`,
  ],
  [
    "a service image",
    (name) => inService(`image: "acme/${name}:latest"`),
    (name) => `image 'acme/${name}:latest' uses`,
  ],
  [
    "a default tag",
    (name) => inService(`image: "acme/${name}:\${TAG:-latest}"`),
    (name) =>
      `image 'acme/${name}:\${TAG:-latest}' resolves to 'acme/${name}:latest'`,
  ],
  [
    "a default image",
    (name) => inService(`image: "\${AUTH_IMAGE:-acme/${name}}"`),
    (name) => `image '\${AUTH_IMAGE:-acme/${name}}' resolves to 'acme/${name}'`,
  ],
  [
    "the image of a service",
    (name) => ({ [COMPOSE]: `services:\n  ${name}: {image: nginx}\n` }),
    (name) => `Service '${name}' image 'nginx' does`,
  ],
  [
    "a build context",
    (name) =>
      inService(
        `build: {context: ., additional_contexts: {${name}: "docker-image://acme/${name}"}}`
      ),
    (name) => `build context '${name}' image 'acme/${name}' does`,
  ],
  [
    "a model",
    (name) =>
      inService(
        "image: a:1",
        `models:\n  ${name}: {model: "ai/${name}:latest"}\n`
      ),
    (name) => `Model '${name}' artifact 'ai/${name}:latest' uses`,
  ],
  [
    "a mounted path",
    (name) => inService(`volumes: ["/srv/${name}:/run/${name}"]`),
    (name) => `host path '/srv/${name}' read-write at '/run/${name}'`,
  ],
  [
    "a base image",
    (name) => inDockerfile(`FROM acme/${name}:latest AS app\nUSER 1\n`),
    (name) => `Base image 'acme/${name}:latest' uses`,
  ],
  [
    "a base image that may be slim",
    (name) => inDockerfile(`FROM acme/${name}:22-bookworm\nUSER 1\n`),
    (name) => `Base image 'acme/${name}:22-bookworm' may be`,
  ],
  [
    "a base image from an argument",
    (name) =>
      inDockerfile(`ARG IMG=acme/${name}:latest\nFROM $IMG AS app\nUSER 1\n`),
    (name) => `Base image '$IMG' resolves to 'acme/${name}:latest'`,
  ],
  [
    "the source of a COPY",
    (name) =>
      inDockerfile(`FROM a:1\nCOPY --from=acme/${name}:latest /a /a\nUSER 1\n`),
    (name) => `from image 'acme/${name}:latest', which`,
  ],
  [
    "a stage",
    (name) =>
      inDockerfile(
        `FROM node:22 AS ${name}\nRUN npm install\nFROM ${name}\nUSER 1\n`
      ),
    (name) => `in stage '${name}', whose`,
  ],
  [
    "a secret mount",
    (name) =>
      inDockerfile(
        `FROM a:1\nCOPY . .\nRUN --mount=type=secret,id=${name} npm install\nUSER 1\n`
      ),
    (name) => `'--mount=type=secret,id=${name} npm install'`,
  ],
  [
    "an added file",
    (name) => inDockerfile(`FROM a:1\nADD ${name}.json /etc/\nUSER 1\n`),
    (name) => `'${name}.json /etc/'`,
  ],
];

describe("a message shows the name that its finding is about", () => {
  test.each(NAME_PLACES)("as %s", (_place, write, said) => {
    for (const name of NAMES) {
      expect(messagesOf(write(name)).join("\n")).toContain(said(name));
    }
  });

  test("with the password of its URL hidden", () => {
    const password = ["plain", "word"].join("");

    const messages = messagesOf(
      inDockerfile(`FROM a:1\nADD https://me:${password}@h.test/auth /a\n`)
    ).join("\n");

    expect(messages).toContain("'https://***@h.test/auth'");
    expect(messages).not.toContain(password);
  });
});

// Only the text in front of it says that this one is a password.
const VALUE = ["plain", "value"].join("");
const NAMED = `API_TOKEN ${VALUE}`;

const HIDDEN_PLACES: readonly (readonly [
  place: string,
  files: Files,
  said: string,
])[] = [
  [
    "the key of an ENV",
    inDockerfile(`FROM a:1\nENV "${NAMED}_PASSWORD"=notareal1\nUSER 1\n`),
    "secret found in ENV: '***'",
  ],
  [
    "the key of an environment",
    inService(`environment: {"${NAMED}_PASSWORD": notareal1}`),
    "environment: '***'",
  ],
  [
    "the key of a build argument",
    inService(`build: {context: ., args: {"${NAMED}_PASSWORD": notareal1}}`),
    "build args: '***'",
  ],
  [
    "the service of volumes_from",
    {
      [COMPOSE]: [
        "services:",
        `  "${NAMED}":`,
        "    image: tecnativa/docker-socket-proxy:0.3.0",
        "    environment: {CONTAINERS: 1}",
        '    volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"]',
        "  web:",
        "    image: a:1",
        `    volumes_from: ["${NAMED}"]`,
        "",
      ].join("\n"),
    },
    "takes the mounts of service '***'",
  ],
  [
    "the name of a config",
    inService(
      `configs: ["${NAMED}"]`,
      `configs:\n  "${NAMED}": {file: /etc}\n`
    ),
    "onfig '***' bind-mounts '/etc'",
  ],
  [
    "the file of a config",
    inService(
      "configs: [a]",
      `configs:\n  a: {file: "/run/${NAMED}/a.sock"}\n`
    ),
    "onfig 'a' bind-mounts '***'",
  ],
  [
    "the target of a build",
    {
      ...inService(`build: {context: ., target: "jwtsecret=${VALUE}"}`),
      [DOCKERFILE]: `FROM a:1 AS jwtSecret=${VALUE}\nFROM a:1\nUSER 1\n`,
    },
    "whose target is '***'",
  ],
  [
    "a base image that may be slim",
    inDockerfile(`FROM --platform=API_TOKEN=two ${VALUE}:22\nUSER 1\n`),
    "Base image '***' may be",
  ],
  [
    "a base image that may be slim once resolved",
    inDockerfile(
      `ARG V=22\nFROM --platform=API_TOKEN=two ${VALUE}:$V\nUSER 1\n`
    ),
    "Base image '***' resolves to '***' by default, which may be",
  ],
  [
    "a build context with the name of a secret",
    inService(
      `build: {context: ., additional_contexts: {DB_PASSWORD: "docker-image://${VALUE}"}}`
    ),
    "build context 'DB_PASSWORD' image '***' does",
  ],
  // No image has a capital in its name.
  [
    "the image of a service with the name of a secret",
    { [COMPOSE]: `services:\n  DB_PASSWORD: {image: "Ab${VALUE}"}\n` },
    "Service 'DB_PASSWORD' image '***' does",
  ],
  [
    "a volume of a service with the name of a secret",
    {
      [COMPOSE]: `services:\n  DB_PASSWORD:\n    image: a:1\n    volumes: [{type: image, source: "Ab${VALUE}", target: /a}]\n`,
    },
    "Service 'DB_PASSWORD' volume image '***' does",
  ],
  [
    "a model with the name of a secret",
    inService("image: a:1", `models:\n  DB_PASSWORD: {model: "Ab${VALUE}"}\n`),
    "Model 'DB_PASSWORD' artifact '***' does",
  ],
  [
    "the target of a mount",
    inService(`volumes: [{type: bind, source: /etc, target: "pwd ${VALUE}"}]`),
    "read-write at '***'",
  ],
  [
    "a stage that lost its capitals",
    inDockerfile(
      `FROM a:1 AS jwtSecret=${VALUE}\nRUN npm install\nFROM jwtSecret=${VALUE}\nUSER 1\n`
    ),
    "in stage '***'",
  ],
  [
    "a base image built from a secret",
    inDockerfile(
      `ARG DB_PASSWORD=${VALUE}\nARG IMG=acme/$DB_PASSWORD\nFROM $IMG\nUSER 1\n`
    ),
    "'$IMG' resolves to '***'",
  ],
  [
    "a slim base image built from a secret",
    inDockerfile(
      `ARG DB_PASSWORD=${VALUE}\nARG IMG=ubuntu:$DB_PASSWORD\nFROM $IMG\nUSER 1\n`
    ),
    "'$IMG' resolves to '***' by default, which may be",
  ],
  [
    "a download built from a secret",
    inDockerfile(
      `FROM a:1\nARG API_TOKEN=${VALUE}\nARG U=https://h.test/$API_TOKEN/a\nADD $U /a\nUSER 1\n`
    ),
    "'$U', which resolves to '***'",
  ],
  [
    "a download built from a secret with a dollar sign in front",
    inDockerfile(
      `FROM a:1\nARG API_TOKEN="$${VALUE}"\nARG U=https://h.test/$API_TOKEN/a\nADD $U /a\nUSER 1\n`
    ),
    "'$U', which resolves to '***'",
  ],
  [
    "a user built from a secret",
    inDockerfile(
      `FROM a:1\nARG API_TOKEN=${VALUE}\nARG U=0:$API_TOKEN\nUSER $U\n`
    ),
    "'USER $U' resolves to '***'",
  ],
];

describe("a message hides a value under the name of a secret", () => {
  test.each(HIDDEN_PLACES)("in %s", (_place, files, said) => {
    const messages = messagesOf(files).join("\n");

    expect(messages).toContain(said);
    expect(messages).not.toContain(VALUE);
  });
});
