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

// Only the text around it says that this one is a password.
const VALUE = ["plain", "value"].join("");
const RANDOM = "a1".repeat(20);
const VAR = "$";

const messageOf = (files: Files): string => messagesOf(files).join("\n");

const NAMES = [
  "acme/auth",
  "auth",
  "ghcr.io/acme/token-service",
  "myorg/auth-service",
  "acme/password-reset",
  "acme/credentials-api",
  "localhost:5000/oauth2-token",
];

const IMAGE_PLACES: readonly (readonly [
  place: string,
  write: (image: string) => Files,
  said: (image: string) => string,
])[] = [
  [
    "a service",
    (image) => inService(`image: "${image}:latest"`),
    (image) => `Service 'web' image '${image}:latest' uses`,
  ],
  [
    "a service with a default tag",
    (image) => inService(`image: "${image}:\${TAG:-latest}"`),
    (image) =>
      `image '${image}:\${TAG:-latest}' resolves to '${image}:latest' by`,
  ],
  [
    "a build context",
    (image) =>
      inService(
        `build: {context: ., additional_contexts: {base: "docker-image://${image}:latest"}}`
      ),
    (image) => `build context 'base' image '${image}:latest' uses`,
  ],
  [
    "a volume",
    (image) =>
      inService(
        `image: a:1\n    volumes: [{type: image, source: "${image}:latest", target: /a}]`
      ),
    (image) => `volume image '${image}:latest' uses`,
  ],
  [
    "a model",
    (image) =>
      inService("image: a:1", `models: {llm: {model: "${image}:latest"}}\n`),
    (image) => `Model 'llm' artifact '${image}:latest' uses`,
  ],
  [
    "a FROM",
    (image) => inDockerfile(`FROM ${image}:latest\nUSER 1\n`),
    (image) => `Base image '${image}:latest' uses`,
  ],
  [
    "a FROM with a platform and a stage",
    (image) =>
      inDockerfile(`FROM --platform=$BUILDPLATFORM ${image} AS auth\nUSER 1\n`),
    (image) => `Base image '${image}' does not`,
  ],
  [
    "a FROM with a tag from a variable",
    (image) =>
      inDockerfile(`ARG TAG=latest\nFROM ${image}:$TAG AS app\nUSER 1\n`),
    (image) => `'${image}:$TAG' resolves to '${image}:latest' by`,
  ],
  [
    "a FROM with the image from a variable",
    (image) =>
      inDockerfile(`ARG IMG=${image}:latest\nFROM $IMG AS app\nUSER 1\n`),
    (image) => `'$IMG' resolves to '${image}:latest' by default, which uses`,
  ],
  [
    "a base image that may be slim",
    (image) => inDockerfile(`FROM ${image}:latest AS app\nUSER 1\n`),
    (image) => `Base image '${image}:latest' may be`,
  ],
  [
    "a COPY",
    (image) =>
      inDockerfile(`FROM a:1\nCOPY --from=${image}:latest /a /a\nUSER 1\n`),
    (image) => `COPY takes files from image '${image}:latest', which`,
  ],
  [
    "a mount",
    (image) =>
      inDockerfile(
        `FROM a:1\nRUN --mount=type=bind,from=${image}:latest,target=/a x\nUSER 1\n`
      ),
    (image) => `RUN mounts files from image '${image}:latest', which`,
  ],
];

const fromRegistry = (registry: string): Files =>
  inDockerfile(
    `ARG REG=${VALUE}\nFROM ${registry}/auth:latest AS app\nUSER 1\n`
  );

describe("a message shows the name of an image in full", () => {
  test.each(IMAGE_PLACES)("in %s", (_place, write, said) => {
    for (const image of NAMES) {
      expect(messageOf(write(image))).toContain(said(image));
    }
  });

  test("with a variable for the registry, whose value stays hidden", () => {
    expect(messageOf(fromRegistry("$REG"))).toContain(
      "'$REG/auth:latest' resolves to '***' by default, which uses"
    );
    expect(messageOf(fromRegistry(`${VAR}{OTHER:-ghcr.io}`))).toContain(
      `'${VAR}{OTHER:-ghcr.io}/auth:latest' resolves to 'ghcr.io/auth:latest'`
    );
  });

  test("with a version that is no value of the name", () => {
    expect(messageOf(inDockerfile("FROM auth:1\nUSER 1\n"))).toContain(
      "'auth:1'"
    );
  });
});

// Each `~` is where the value goes. Every one of these is `***` before this rule too.
const HIDDEN_FILES: readonly (readonly [place: string, files: Files])[] = [
  ...[
    `FROM ${VAR}{API_TOKEN-~} AS app`,
    `FROM ${VAR}{API_TOKEN-~}:latest`,
    "ARG API_TOKEN_IMAGE=acme/~\nFROM $API_TOKEN_IMAGE",
    "ARG API_TOKEN_IMAGE=acme/~:latest\nFROM $API_TOKEN_IMAGE AS app",
    "ARG API_TOKEN=~\nARG IMG=acme/auth:$API_TOKEN\nFROM $IMG",
    `FROM ${VAR}{SECRET_REPO:-acme/~:latest}`,
    "ARG PASSWORD_TAG=~\nFROM acme/web:$PASSWORD_TAG",
    "ARG X=~\nFROM acme/auth/$X",
    "ARG X=~\nFROM $X/auth:latest",
    "ARG IMG=acme/auth:~\nFROM $IMG",
    "ARG SIGNING_KEY_REPO=~\nARG REG=ghcr.io/$SIGNING_KEY_REPO\nFROM $REG/auth",
    "ARG X=~\nFROM acme/auth-$X:latest",
    "FROM acme/auth:~ AS app",
    "FROM auth:12345/~:latest AS app",
    "FROM --platform=API_TOKEN=two ~:latest AS app",
    "FROM --platform=password ~:latest AS app",
    `FROM a:1\nCOPY . .\nRUN npm install ${VAR}{API_TOKEN-~:latest}`,
    "FROM a:1\nCOPY . .\nRUN --mount=type=secret,id=API_TOKEN,src=~ npm install",
    "FROM a:1\nADD token.json /~",
  ].map((text) => [text, inDockerfile(`${text}\nUSER root\n`)] as const),
  ...[
    'image: a:1\n    volumes: ["/srv/token/~:/x"]',
    `image: "${VAR}{SECRET_REPO:-acme/~:latest}"`,
    `image: "${VAR}{AUTH_IMAGE:-acme/~}"`,
    `image: a:1\n    user: "0:${VAR}{PASSWORD_UID:-~}"`,
  ].map((text) => [text, inService(text)] as const),
];

const withValue = (files: Files, value: string): Files =>
  Object.fromEntries(
    Object.entries(files).map(([file, text]) => [
      file,
      text.replaceAll("~", () => value),
    ])
  );

describe("a message hides a value under the name of a secret", () => {
  test.each(HIDDEN_FILES)("in %s", (_place, files) => {
    for (const value of [VALUE, RANDOM]) {
      const message = messageOf(withValue(files, value));

      expect(message).toContain("***");
      expect(message).not.toContain(value);
    }
  });

  test("shows no more of an image than before below such a key", () => {
    const image = "acme/auth:latest";

    const files = [
      { [COMPOSE]: `services: {api_token: {image: "${image}"}}\n` },
      inService(
        `build: {context: ., additional_contexts: {DB_PASSWORD: "docker-image://${image}"}}`
      ),
      inService("image: a:1", `models: {auth: {model: "${image}"}}\n`),
    ];

    for (const file of files) {
      expect(messageOf(file)).toContain("'acme/auth:***'");
    }
  });
});

// A part of a name can be a token that somebody pasted there.
test.each([
  RANDOM,
  "a1".repeat(8),
  "f".repeat(21),
  "12345678",
  ["ab12cd34", "ab12", "4b12", "ab12", "ab12cd34ef56"].join("-"),
  ["ab_", "Cd-", "Ef"].join("1"),
])("a base image with the random part %s is hidden as before", (part) => {
  expect(
    messageOf(inDockerfile(`FROM acme/auth-${part} AS app\nUSER 1\n`))
  ).toContain("Base image '***' does not");
});

const buildWith = (argument: string, dockerfile: string) => ({
  ...inService(`build: {context: ., args: {${argument}}}`),
  [DOCKERFILE]: dockerfile,
});

// The line that uses the value has a word such as `auth` in it. Each `~` is where the value goes.
const HIDDEN_ON_MAIN: readonly (readonly [place: string, files: Files])[] = [
  [
    "a user when the masked build has no such stage",
    inDockerfile(
      `ARG DB_PASSWORD=b\nARG IMG=$DB_PASSWORD\nFROM a AS b\nENV API_TOKEN=~\nENV U=root:$API_TOKEN\nFROM $IMG\nUSER ${VAR}{U:?auth}\n`
    ),
  ],
  [
    "a download when the masked build has no such stage",
    inDockerfile(
      `ARG DB_PASSWORD=b\nARG IMG=$DB_PASSWORD\nFROM a AS b\nENV API_TOKEN=~\nENV U=https://h.test/$API_TOKEN\nFROM $IMG\nADD ${VAR}{U:?auth} /a\nUSER 1\n`
    ),
  ],
  [
    "a user of a stage two below when the masked build has no such stage",
    inDockerfile(
      `ARG DB_PASSWORD=b\nFROM a AS b\nENV API_TOKEN=~\nENV U=root:$API_TOKEN\nFROM $DB_PASSWORD AS c\nRUN x\nFROM c\nUSER ${VAR}{U:?auth}\n`
    ),
  ],
  [
    "a user from an image name when the masked build has no such stage",
    inDockerfile(
      `ARG DB_PASSWORD=b\nFROM a AS b\nENV API_TOKEN=~\nENV AUTH_IMAGE=root:$API_TOKEN\nFROM $DB_PASSWORD\nUSER ${VAR}{AUTH_IMAGE:?no}\n`
    ),
  ],
  [
    "a user from an ENV that a trigger sets",
    inDockerfile(
      "FROM a AS b\nONBUILD ENV API_TOKEN=~\nFROM b\nARG AUTH_IMAGE=root:$API_TOKEN\nUSER $AUTH_IMAGE\n"
    ),
  ],
  [
    "a user from an ARG that a trigger sets",
    inDockerfile(
      `FROM a AS b\nONBUILD ARG API_TOKEN=~\nFROM b\nARG U=root:$API_TOKEN\nUSER ${VAR}{U:?auth}\n`
    ),
  ],
  [
    "a user from a trigger of a stage two above",
    inDockerfile(
      `FROM a AS b\nONBUILD ENV API_TOKEN=~\nFROM b AS c\nFROM c\nENV U=0:$API_TOKEN\nUSER ${VAR}{U:?auth}\n`
    ),
  ],
  [
    "a user from a trigger of a stage with a number",
    inDockerfile(
      `FROM a AS 0\nONBUILD ENV API_TOKEN=~\nFROM 0\nENV U=0:$API_TOKEN\nUSER ${VAR}{U:?auth}\n`
    ),
  ],
  [
    "a download from triggers",
    inDockerfile(
      "FROM a AS b\nONBUILD ARG API_TOKEN=~\nONBUILD ARG U=$API_TOKEN\nFROM b\nADD https://h.test/auth/$U /a\nUSER 1\n"
    ),
  ],
  [
    "a user from an argument of the build",
    buildWith(
      `U: "0:${VAR}{DB_PASSWORD:-~}"`,
      `FROM a:1\nARG U\nUSER ${VAR}{U:?auth}\n`
    ),
  ],
  [
    "a download from an argument of the build",
    buildWith(
      `U: "https://h.test/${VAR}{DB_PASSWORD:-~}"`,
      `FROM a:1\nARG U\nADD ${VAR}{U:?auth} /a\nUSER 1\n`
    ),
  ],
  [
    "a download from a URL that no rule takes for a secret",
    inDockerfile(
      `FROM a:1\nENV API_TOKEN=https://h.test/~\nARG U=$API_TOKEN\nADD ${VAR}{U:?auth} /a\nUSER 1\n`
    ),
  ],
  [
    "a download from a path that no rule takes for a secret",
    inDockerfile(
      `FROM a:1\nENV API_TOKEN=/~/a\nARG U=https://h.test$API_TOKEN\nADD ${VAR}{U:?auth} /a\nUSER 1\n`
    ),
  ],
  [
    "a download from a file that no rule takes for a secret",
    inDockerfile(
      `FROM a:1\nENV API_TOKEN=~.txt\nARG U=https://h.test/$API_TOKEN\nADD ${VAR}{U:?auth} /a\nUSER 1\n`
    ),
  ],
  [
    "a user from a name that a variable gives",
    inDockerfile(
      `FROM a:1\nARG KN=API_TOKEN\nENV $KN=${VAR}~\nARG U=0:$API_TOKEN\nUSER ${VAR}{U:?auth}\n`
    ),
  ],
  [
    "a base image that is no image",
    inDockerfile("ARG API_TOKEN_IMAGE=~\nFROM $API_TOKEN_IMAGE\nUSER 1\n"),
  ],
  [
    "a base image behind the name of a secret",
    inDockerfile("ARG X=~\nFROM acme/auth/$X\nUSER 1\n"),
  ],
  [
    "a base image from the default of a secret",
    inDockerfile(
      `ARG AUTH_IMAGE=acme/${VAR}{DB_PASSWORD:-~}\nFROM $AUTH_IMAGE\nUSER 1\n`
    ),
  ],
  [
    "the user of a service that is no user",
    inService(`user: "0:${VAR}{PASSWORD_UID:-~}"`),
  ],
];

// The masks find these, and no word in the line does.
const HIDDEN_BY_MASKS: readonly (readonly [place: string, files: Files])[] = [
  [
    "a user from a trigger",
    inDockerfile(
      "FROM a AS b\nONBUILD ENV A=b API_TOKEN=~\nFROM b\nENV U=0:$API_TOKEN\nUSER $U\n"
    ),
  ],
  [
    "a user from an argument of the build",
    buildWith(`U: "0:${VAR}{DB_PASSWORD:-~}"`, "FROM a:1\nARG U\nUSER $U\n"),
  ],
  [
    "a base image from an argument of the build",
    buildWith(
      `IMG: "acme/${VAR}{DB_PASSWORD:-~}"`,
      "ARG IMG\nFROM $IMG\nUSER 1\n"
    ),
  ],
  [
    "a user from a name that a variable gives",
    inDockerfile(
      `FROM a:1\nARG KN=API_TOKEN\nENV $KN=${VAR}~\nARG U=0:$API_TOKEN\nUSER $U\n`
    ),
  ],
  [
    "a user from a connection string that lost its names",
    inDockerfile(
      `FROM a:1\nENV DSN="host=db password=~"\nUSER 0:${VAR}{DSN#*d=}\n`
    ),
  ],
  [
    "a base image from the default of a secret",
    inDockerfile(`ARG IMG=acme/${VAR}{DB_PASSWORD:-~}\nFROM $IMG\nUSER 1\n`),
  ],
  [
    "a base image from a name that holds another variable",
    inDockerfile(
      "ARG P=~\nARG AUTH_VERSION=$P\nARG U=acme/$AUTH_VERSION\nFROM $U\nUSER 1\n"
    ),
  ],
  [
    "a base image from a part that is no tag",
    inDockerfile(
      "ARG TOKEN_TAG=~\nARG IMG=acme/web-$TOKEN_TAG\nFROM $IMG\nUSER 1\n"
    ),
  ],
];

describe("a message hides a value that comes through a build", () => {
  test.each([...HIDDEN_ON_MAIN, ...HIDDEN_BY_MASKS])(
    "in %s",
    (_place, files) => {
      const messages = messageOf(withValue(files, VALUE));

      expect(messages).toMatch(/resolves to '\*{3}'/u);
      expect(messages).not.toContain(VALUE);
    }
  );
});
