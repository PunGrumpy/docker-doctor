import { describe, expect, test } from "bun:test";

import { redactSecrets } from "../src/rules/redact-secrets";

// Built here so no token-shaped literal sits in the source.
const FAKE_NPM_TOKEN = `npm_${"a1B2c3".repeat(6)}`;
const FAKE_VALUE = "abcd1234abcd1234";

describe("redactSecrets on config set", () => {
  test("masks an npm token and keeps the next command", () => {
    const masked = redactSecrets(
      `npm config set //registry.npmjs.org/:_authToken ${FAKE_NPM_TOKEN} && npm ci`
    );

    expect(masked).not.toContain(FAKE_NPM_TOKEN);
    expect(masked).toContain("npm ci");
  });

  test.each([
    `npm config set //registry.npmjs.org/:_authToken ${FAKE_VALUE} && npm ci`,
    `yarn config set npmAuthToken ${FAKE_VALUE}`,
    `pnpm config set //registry.npmjs.org/:_authToken ${FAKE_VALUE}`,
    `npm config set -g //registry.npmjs.org/:_authToken ${FAKE_VALUE}`,
    `npm config set --location=project //registry.npmjs.org/:_authToken ${FAKE_VALUE}`,
  ])("masks the value of %s", (line) => {
    expect(redactSecrets(line)).not.toContain(FAKE_VALUE);
  });

  test("masks a quoted value whole", () => {
    const masked = redactSecrets(
      `pnpm config set //registry.npmjs.org/:_password "${FAKE_VALUE} second-word" && pnpm install`
    );

    expect(masked).not.toContain(FAKE_VALUE);
    expect(masked).not.toContain("second-word");
    expect(masked).toContain("pnpm install");
  });

  test.each([
    "npm config set registry https://registry.example.com",
    "npm config set //registry.npmjs.org/:_authToken $NPM_TOKEN",
    `npm config set //registry.npmjs.org/:_authToken "$NPM_TOKEN"`,
    `npm config set //registry.npmjs.org/:_authToken=\${NPM_TOKEN} --location=project`,
    `npm config set _authToken=\${NPM_TOKEN} --global`,
  ])("leaves %s as written", (line) => {
    expect(redactSecrets(line)).toBe(line);
  });
});

// Every spelling of `config set` a shell accepts, with or without flags
// between `set` and the key, and with or without a value after a flag.
const FAKE_TOKEN = "fakevaluefakevaluefake";

describe("redactSecrets on config set spacing and flags", () => {
  test.each([
    `npm config set //registry.npmjs.org/:_authToken ${FAKE_TOKEN}`,
    `npm config  set //registry.npmjs.org/:_authToken ${FAKE_TOKEN}`,
    `npm config\tset _authToken ${FAKE_TOKEN}`,
    `npm config set --location=project _authToken ${FAKE_TOKEN}`,
    `npm config set --global _authToken ${FAKE_TOKEN}`,
    `yarn config set -H npmAuthToken ${FAKE_TOKEN}`,
    `acme-config set _authToken ${FAKE_TOKEN}`,
  ])("masks the value of %s", (line) => {
    const masked = redactSecrets(line);

    expect(masked).not.toContain(FAKE_TOKEN);
    expect(masked).toEndWith(" ***");
  });

  test("masks the value after a flag with a spaced value and keeps the flag value", () => {
    expect(
      redactSecrets(
        `npm config set --location project //registry.npmjs.org/:_authToken ${FAKE_TOKEN}`
      )
    ).toBe(
      "npm config set --location project //registry.npmjs.org/:_authToken ***"
    );
  });

  test("masks a quoted value with spaces whole", () => {
    expect(
      redactSecrets(`pnpm config set _authToken "${FAKE_TOKEN} with spaces"`)
    ).toBe("pnpm config set _authToken ***");
  });

  test.each([
    "npm config set registry https://registry.example.com/",
    "git config set user.name Ada",
    "npm config set --location project registry https://registry.example.com/",
    "npm config set _authToken $NPM_TOKEN",
    `npm config set _authToken \${NPM_TOKEN}`,
    "npm config set _authToken --json",
    `myconfig set _authToken ${FAKE_TOKEN}`,
    `reconfig set _authToken ${FAKE_TOKEN}`,
  ])("leaves %s as written", (line) => {
    expect(redactSecrets(line)).toBe(line);
  });
});

// A `--` that ends the options and a backslash that joins two lines both
// sit between the words the shell passes to `config set`.
describe("redactSecrets on config set across `--` and line continuations", () => {
  test.each([
    `npm config set _authToken -- ${FAKE_TOKEN} && npm install`,
    `npm config set //registry.npmjs.org/:_authToken -- ${FAKE_TOKEN}`,
    `npm config set -- _authToken ${FAKE_TOKEN}`,
    `npm config set \\\n    _authToken ${FAKE_TOKEN} && npm install`,
    `npm config set\\\n    _authToken ${FAKE_TOKEN}`,
    `npm config \\\n    set _authToken ${FAKE_TOKEN}`,
    `npm config set _authToken \\\n    ${FAKE_TOKEN}`,
    `npm config set _authToken\\\n    ${FAKE_TOKEN}`,
    `npm config set \\\r\n    _authToken ${FAKE_TOKEN}`,
  ])("masks the value of %j", (line) => {
    const masked = redactSecrets(line);

    expect(masked).not.toContain(FAKE_TOKEN);
    expect(masked).toContain("***");
  });

  test("keeps the `--` and the command after it", () => {
    expect(
      redactSecrets(`npm config set _authToken -- ${FAKE_TOKEN} && npm install`)
    ).toBe("npm config set _authToken -- *** && npm install");
  });

  test("keeps the continuation", () => {
    expect(
      redactSecrets(`npm config set \\\n    _authToken ${FAKE_TOKEN}`)
    ).toBe("npm config set \\\n    _authToken ***");
  });

  test.each([
    "npm config set registry -- https://registry.example.com/",
    "npm config set _authToken -- $NPM_TOKEN",
    "npm config set \\\n    _authToken $NPM_TOKEN",
  ])("leaves %j as written", (line) => {
    expect(redactSecrets(line)).toBe(line);
  });
});

describe("redactSecrets on an npm access token", () => {
  test("masks the token under no key", () => {
    expect(redactSecrets(`echo ${FAKE_NPM_TOKEN}`)).not.toContain(
      FAKE_NPM_TOKEN
    );
  });

  test.each(["npm_config_cache=/tmp/cache", "npm_lifecycle_event"])(
    "leaves %s as written",
    (text) => {
      expect(redactSecrets(text)).toBe(text);
    }
  );
});
