import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const SECRET = "Hunter2Zq9Xw";

// The key of a word can start with the end of another value.
test.each([
  [`ENV DSN=Database=my ${SECRET};Password=x7Kq9ab`, "Password"],
  [`ENV DSN="db ${SECRET};Password=x7Kq9ab"`, "Password"],
  [`ENV DSN="db ${SECRET}/x;password=x7Kq9ab"`, "password"],
  [`ENV DSN="db app:${SECRET}@h:1/x?access_token=x7Kq9ab"`, "access_token"],
  [`ENV DSN db app:${SECRET}@h:1/x&access_token=x7Kq9ab`, "access_token"],
  [`ENV DSN="db {${SECRET}}password=x7Kq9ab"`, "password"],
])("the message about %s names %s alone", (line, name) => {
  const messages = runDockerfileRules(
    parseDockerfile(`FROM alpine:3.21\n${line}\n`),
    "Dockerfile",
    []
  )
    .filter(({ rule }) => rule === "docker-doctor/no-secrets-in-env")
    .map(({ message }) => message);

  expect(messages.length).toBeGreaterThan(0);
  expect(messages.at(-1)).toContain(`'${name}'`);
  expect(messages.join("\n")).not.toContain(SECRET);
});
