import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { resolveMasked } from "../src/rules/masked-variables";

const VALUE = ["plain", "value"].join("");

const maskedArgs = (content: string): string[] => {
  const instructions = parseDockerfile(content);

  return resolveMasked(
    { instructions, options: {} },
    instructions,
    (masked) => [...masked]
  )().map(({ args }) => args);
};

test("the masked build hides each value and keeps the text around it", () => {
  expect(
    maskedArgs(
      [
        "FROM a:1",
        `ENV A=b API_TOKEN=${VALUE} C=d`,
        `ENV DB_PASSWORD ${VALUE}`,
        `ONBUILD ENV A=b API_TOKEN=${VALUE} C=d`,
        `ONBUILD ARG API_TOKEN=${VALUE}`,
        "ONBUILD USER app",
      ].join("\n")
    )
  ).toEqual([
    "a:1",
    "A=b API_TOKEN=*** C=d",
    "DB_PASSWORD ***",
    "ENV A=b API_TOKEN=*** C=d",
    "ARG API_TOKEN=***",
    "USER app",
  ]);
});

test("a build without a secret is not resolved again", () => {
  const instructions = parseDockerfile("FROM a:1\nARG TAG=22\n");
  const plain = {};

  const masked = resolveMasked(
    { instructions, options: {} },
    plain,
    () => ({})
  );

  expect(masked()).toBe(plain);
});
