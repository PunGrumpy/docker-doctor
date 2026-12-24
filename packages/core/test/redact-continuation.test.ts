import { describe, expect, test } from "bun:test";

import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { leastCpuMilliseconds } from "./cpu-time";

// BuildKit joins a line that ends in the escape character and then spaces or
// tabs, and skips comment and blank lines inside the join
// (moby/buildkit frontend/dockerfile/parser/parser.go). The mask must join
// the same lines, or a value BuildKit passes to `config set` prints as
// written.
const FAKE_TOKEN = "fakevaluefakevaluefake";

describe("redactSecrets on a continuation with trailing blanks", () => {
  test.each([
    `npm config set _authToken \\  \n    ${FAKE_TOKEN} && npm install`,
    `npm config set _authToken \\\t\n    ${FAKE_TOKEN}`,
    `npm config set \\ \r\n    _authToken ${FAKE_TOKEN}`,
  ])("masks the value of %j", (text) => {
    expect(redactSecrets(text)).not.toContain(FAKE_TOKEN);
  });

  test("keeps the backslash and the blanks after it", () => {
    expect(
      redactSecrets(`npm config set _authToken \\  \n    ${FAKE_TOKEN}`)
    ).toBe("npm config set _authToken \\  \n    ***");
  });

  test("keeps the line breaks of a quoted value it masks", () => {
    expect(
      redactSecrets('export API_KEY="fake \\\nvalue" && npm install')
    ).toBe("export API_KEY=***\n && npm install");
  });
});

describe("redactSecretLines on lines BuildKit joins", () => {
  test("masks a value after a backslash with trailing spaces", () => {
    expect(
      redactSecretLines([
        "RUN npm config set _authToken \\  ",
        `    ${FAKE_TOKEN} && npm install`,
      ])
    ).toEqual(["RUN npm config set _authToken \\  ", "    *** && npm install"]);
  });

  test.each([
    ["a comment", "# note"],
    ["an indented comment", "    # note"],
    ["a blank line", ""],
  ])("masks a value after %s inside the continuation", (_name, skipped) => {
    expect(
      redactSecretLines([
        "RUN npm config set _authToken \\",
        skipped,
        `    ${FAKE_TOKEN} && npm install`,
      ])
    ).toEqual([
      "RUN npm config set _authToken \\",
      skipped,
      "    *** && npm install",
    ]);
  });

  test("masks a value after a comment line that ends in a carriage return", () => {
    expect(
      redactSecretLines([
        "RUN npm config set _authToken \\\r",
        "# note\r",
        `    ${FAKE_TOKEN}\r`,
      ])
    ).toEqual(["RUN npm config set _authToken \\\r", "# note\r", "    ***\r"]);
  });

  test.each([
    ["a backslash", "&& \\"],
    ["a backslash and a space", "&& \\ "],
  ])(
    "masks a config set value joined by %s to a quoted value that spans lines",
    (_name, join) => {
      expect(
        redactSecretLines([
          "RUN npm config set _authToken \\",
          `    ${FAKE_TOKEN} ${join}`,
          "    # note",
          '    export API_KEY="fake \\',
          'value" && npm install',
        ])
      ).toEqual([
        "RUN npm config set _authToken \\",
        `    *** ${join}`,
        "    # note",
        "    export API_KEY=***",
        " && npm install",
      ]);
    }
  );

  test("masks the word after a secret flag across trailing spaces and a comment", () => {
    expect(
      redactSecretLines([
        "RUN login --password \\  ",
        "    # note",
        `    ${FAKE_TOKEN} && true`,
      ])
    ).toEqual(["RUN login --password \\  ", "    # note", "    *** && true"]);
  });

  test("joins lines with the escape character a Dockerfile sets", () => {
    expect(
      redactSecretLines([
        "# escape=`",
        "FROM mcr.microsoft.com/windows/servercore:ltsc2022",
        "RUN npm config set _authToken `",
        `    ${FAKE_TOKEN}`,
      ])
    ).toEqual([
      "# escape=`",
      "FROM mcr.microsoft.com/windows/servercore:ltsc2022",
      "RUN npm config set _authToken `",
      "    ***",
    ]);
  });

  test("leaves the lines around a comment that holds no secret", () => {
    const lines = [
      "RUN npm config set registry \\",
      "    # mirror",
      "    https://registry.example.com/ && npm install",
    ];

    expect(redactSecretLines(lines)).toEqual(lines);
  });
});

// Scanned files can come from a pull request, so a file built to make the
// join backtrack must not stall a scan or a CI run.
const ADVERSARIAL_LENGTH = 200_000;
const TIME_LIMIT_MS = 2000;
const TIMEOUT_MS = 60_000;

const adversarialLines = [
  {
    lines: [
      "RUN npm config set _authToken \\",
      ..."  #\n".repeat(ADVERSARIAL_LENGTH / 4).split("\n"),
      "a",
    ],
    name: "comment lines inside one continuation",
  },
  {
    lines: `\\${" ".repeat(ADVERSARIAL_LENGTH)}x`.split("\n"),
    name: "a backslash and a run of spaces",
  },
  {
    lines: "config set token \\ \t\n"
      .repeat(ADVERSARIAL_LENGTH / 20)
      .split("\n"),
    name: "config set leads with trailing blanks",
  },
  {
    lines: [
      "# escape=`",
      ..."`  \n".repeat(ADVERSARIAL_LENGTH / 4).split("\n"),
    ],
    name: "backtick continuations",
  },
  {
    lines: [
      "ENV A=b \\",
      ...'  API_TOKEN="a b;c" \\\n'.repeat(ADVERSARIAL_LENGTH / 22).split("\n"),
      "  C=d",
    ],
    name: "variables on the lines of one ENV",
  },
  {
    lines: [
      `ENV A=b ${'DSN="host=db API_TOKEN=a;b" '.repeat(ADVERSARIAL_LENGTH / 27)}`,
    ],
    name: "variables on one line",
  },
  {
    lines: [`ENV A="${"API_TOKEN=a;b ".repeat(ADVERSARIAL_LENGTH / 14)}`],
    name: "words in a quote that nothing closes",
  },
  {
    lines: [`ENV A=${"token=$B;".repeat(ADVERSARIAL_LENGTH / 9)}`],
    name: "references in a value without blanks",
  },
  {
    lines: [`ENV A='${'token="$B"c '.repeat(ADVERSARIAL_LENGTH / 12)}"'`],
    name: "references that text follows at once",
  },
  {
    lines: "RUN cat <<'#'\nENV A=\"b \\\n#\nENV API_TOKEN=c\n"
      .repeat(ADVERSARIAL_LENGTH / 42)
      .split("\n"),
    name: "heredocs that leave a quote open",
  },
];

describe("redactSecretLines on a long adversarial file", () => {
  test.each(adversarialLines)(
    "finishes 200,000 characters of $name in linear time",
    ({ lines }) => {
      const milliseconds = leastCpuMilliseconds(() => {
        redactSecretLines(lines);
      }, TIME_LIMIT_MS);

      expect(milliseconds).toBeLessThan(TIME_LIMIT_MS);
    },
    TIMEOUT_MS
  );
});
