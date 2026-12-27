import { describe, expect, test } from "bun:test";

import { parseDockerfileDirectives } from "../src/parsers/dockerfile-directives";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const messages = (content: string): string[] =>
  runDockerfileRules(
    parseDockerfile(content),
    "Dockerfile",
    [],
    undefined,
    undefined,
    parseDockerfileDirectives(content)
  )
    .filter(({ rule }) => rule === "docker-doctor/pin-image-version")
    .map(({ line, message }) => `${line} ${message}`);

const DIGEST = `sha256:${"0123456789abcdef".repeat(4)}`;

const MOVING = [
  "nginx:latest",
  "ghcr.io/astral-sh/uv:latest",
  "r:5000/a:latest",
];

const FIXED = [
  "nginx:1.27",
  "nginx",
  "build",
  "0",
  "r:5000/a",
  `nginx:latest@${DIGEST}`,
  "nginx:$TAG",
];

// Ways to take files from an image without a FROM.
const SPELLINGS: [name: string, write: (image: string) => string][] = [
  ["COPY", (image) => `COPY --from=${image} /a /b`],
  ["COPY with a heredoc", (image) => `COPY --from=${image} <<EOF /b\nx\nEOF`],
  [
    "a bind mount",
    (image) => `RUN --mount=type=bind,from=${image},target=/x a`,
  ],
  [
    "a cache mount",
    (image) => `RUN --mount=type=cache,from=${image},target=/x a`,
  ],
  ["a mount with no type", (image) => `RUN --mount=from=${image},target=/x a`],
  [
    "a mount that ends in from",
    (image) => `RUN --mount=target=/x,from=${image} a`,
  ],
  ["a key in capitals", (image) => `RUN --mount=target=/x,FROM=${image} a`],
  ["a quoted field", (image) => `RUN --mount=target=/x,"from=${image}" a`],
  [
    "a quoted flag",
    (image) => `RUN "--mount=target=/x" a\nRUN --mount="from=${image}" a`,
  ],
  [
    "the second mount",
    (image) => `RUN --mount=type=tmpfs,target=/t --mount=from=${image} a`,
  ],
  [
    "a mount after another flag",
    (image) => `RUN --network=none --mount=from=${image} a`,
  ],
  [
    "a mount on the next line",
    (image) => `RUN --network=none \\\n  --mount=from=${image} \\\n  a`,
  ],
  ["a mount of an exec form", (image) => `RUN --mount=from=${image} ["a"]`],
  [
    "a mount of a heredoc",
    (image) => `RUN --mount=from=${image} <<EOF\na\nEOF`,
  ],
];

describe.each(SPELLINGS)(
  "pin-image-version with an image in %s",
  (_name, write) => {
    test.each(["", "ONBUILD "])("reports latest behind %p", (prefix) => {
      const missed = MOVING.filter(
        (image) => messages(`FROM a:1\n${prefix}${write(image)}\n`).length !== 1
      );

      expect(missed).toEqual([]);
    });

    test("accepts what is pinned or may not be an image", () => {
      const reported = FIXED.filter(
        (image) => messages(`FROM a:1\n${write(image)}\n`).length > 0
      );

      expect(reported).toEqual([]);
    });
  }
);

describe("pin-image-version with a RUN mount", () => {
  test("names the image and what RUN does with it", () => {
    expect(
      messages("FROM a:1\nRUN --mount=from=nginx:latest,target=/x cp /x /y")
    ).toEqual([
      "2 RUN mounts files from image 'nginx:latest', which uses the mutable 'latest' tag. This makes builds non-deterministic.",
    ]);
  });

  test("reports each mount, and the last from of one", () => {
    expect(
      messages(
        "FROM a:1\nRUN --mount=from=b:latest --mount=from=c:latest,from=d:1 --mount=from=e:1,from=f:latest x"
      ).map((message) => message.split("'")[1])
    ).toEqual(["b:latest", "f:latest"]);
  });

  test.each([
    "RUN echo --mount=type=bind,from=nginx:latest",
    "RUN -- --mount=from=nginx:latest",
    "RUN --mount=target=/x,source=from=nginx:latest a",
    "RUN <<EOF\n--mount=from=nginx:latest\nEOF",
    "ADD --from=nginx:latest /a /b",
  ])("accepts %p, which mounts no image", (instruction) => {
    expect(messages(`FROM a:1\n${instruction}\n`)).toEqual([]);
  });

  test("follows the escape character of the file", () => {
    expect(
      messages("# escape=`\nFROM a:1\nRUN --mount=from=ngin`x:latest a")
    ).toHaveLength(1);
  });
});
