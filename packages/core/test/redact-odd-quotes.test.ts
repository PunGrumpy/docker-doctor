import { describe, expect, test } from "bun:test";

import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";

const FAKE_VALUE = "Fk3v4lu3Zq9";

interface FileText {
  lines: string[];
  mask: (lines: readonly string[]) => string[];
}

const inDockerfile = (...lines: string[]): FileText => ({
  lines: ["FROM alpine:3.21", ...lines],
  mask: redactSecretLines,
});

const inCompose = (...lines: string[]): FileText => ({
  lines: ["services:", "  app:", ...lines, "    privileged: true"],
  mask: redactComposeLines,
});

const inScript = (...lines: string[]): FileText =>
  inCompose(
    "    command:",
    "      - sh",
    "      - -c",
    "      - |",
    ...lines.map((line) => `        ${line}`)
  );

const NOTE = "don't use 'https://h.test/x?<value>', the vendor's page moved";

describe("a quote that opens no string", () => {
  test.each([
    [
      "in a script of a Compose file",
      inScript(
        "# don't start before the data is there",
        "curl -fsS 'https://h.test/data?<value>' -o /data",
        "chown app /data",
        "exec nginx -g 'daemon off;'"
      ),
    ],
    ["in a comment of a Compose file", inCompose(`    tty: true # ${NOTE}`)],
    [
      "in a page",
      inDockerfile(
        "COPY <<EOF /etc/index.html",
        "<p>Don't panic.</p>",
        "<a href='https://h.test/data?<value>'>x</a>",
        "<p>It's fine</p>",
        "EOF"
      ),
    ],
    ["in a string", inDockerfile(`RUN echo "${NOTE}" > NOTE`)],
    ["in a comment behind a command", inDockerfile(`RUN true # ${NOTE}`)],
    ["in a label", inDockerfile(`LABEL note="${NOTE}"`)],
    [
      "behind the s of a plural",
      inDockerfile("# the vendors' 'https://h.test/x?<value>' is the vendors'"),
    ],
    [
      "at the end of a Windows path",
      inDockerfile(
        String.raw`RUN cd "C:\temp\"; curl.exe "https://h.test/x?<value>" -o a.zip; tar "a.zip"`
      ),
    ],
  ])("%s, leaves the words behind a secret", (_name, { lines, mask }) => {
    const written = lines.map((line) =>
      line.replace("<value>", `sig=${FAKE_VALUE}`)
    );

    expect(mask(written)).toEqual(
      lines.map((line) => line.replace("<value>", "***"))
    );
  });
});

// Each holds an odd number of quotes, or one behind a backslash.
const ODD_FRONTS = [
  "don't",
  "the vendors'",
  "5' tall",
  "rock 'n roll",
  String.raw`cd "C:\temp\";`,
];

// A `·` is a quote.
const COMMANDS = [
  `curl ·https://h.test/x?sig=${FAKE_VALUE}·`,
  `login ·--token=${FAKE_VALUE}·`,
  `sh -c ·login --token ${FAKE_VALUE}·`,
  `docker run -e ·API_TOKEN=w0rds ${FAKE_VALUE}· app`,
  `sh -c ·curl -u me:${FAKE_VALUE}·`,
  `mysql -p·w0rds ${FAKE_VALUE}· db`,
  `login --password ·w0rds ${FAKE_VALUE}·`,
  `API_TOKEN=·w0rds ${FAKE_VALUE}· ./run`,
  `curl -H ·X-Api-Key: w0rds ${FAKE_VALUE}· https://h.test`,
  `echo ·root:w0rds ${FAKE_VALUE}· | chpasswd`,
  `npm set _authToken=·w0rds ${FAKE_VALUE}·`,
].flatMap((command) =>
  ["'", '"'].map((quote) => command.replaceAll("·", quote))
);

const TAILS = [
  "",
  " as the vendor's page says",
  '; tar "a.zip"',
  " 'a b' \"c d\"",
];

const FILES: readonly ((text: string) => FileText)[] = [
  (text) => inDockerfile(`# ${text}`),
  (text) => inDockerfile(`RUN true # ${text}`),
  (text) => inDockerfile(`RUN echo ${text}`),
  (text) => inDockerfile("RUN <<EOF", text, "EOF"),
  (text) => inCompose(`    tty: true # ${text}`),
  (text) => inScript(text, "echo 'x y'"),
];

test.each(ODD_FRONTS)("no secret shows behind %s", (front) => {
  const shown = FILES.flatMap((file) =>
    COMMANDS.flatMap((command) =>
      TAILS.map((tail) => file(`${front} ${command}${tail}`))
    )
  ).filter(({ lines, mask }) => mask(lines).join("\n").includes(FAKE_VALUE));

  expect(shown).toEqual([]);
});

// The quotes of each password open and close in the middle of its word.
const PASSWORDS = [
  [`login --password 'it'"'"'s <value>' go`, "login --password *** go"],
  [`login --token=ab" <value>" go`, "login --token=*** go"],
  [`login --password ab' <value>' go`, "login --password *** go"],
  [`curl -u me:' <value>' https://h.test`, "curl -u *** https://h.test"],
  [`mysql -pab' <value>' db`, "mysql -p*** db"],
  [`export API_KEY=ab"\${X} <value>"`, "export API_KEY=***"],
  [`npm set _authToken=ab" <value>"`, "npm set _authToken=***"],
].map(([command, masked]) => ({
  masked,
  written: command.replace("<value>", FAKE_VALUE),
}));

// The quote that closes a string stands in front of a mark, and a blank or a
// mark stands in front of the quote.
const STRINGS = [
  `echo "using 'npm'";`,
  `echo "Token: ";`,
  `printf 'user: ';`,
  `IFS=',';`,
  `printf x" ";`,
  `test "$A" = " "&&`,
  String.raw`echo 'a'\''b ';`,
  String.raw`echo it\'s "say \"hi\" ";`,
];

describe("a password that is quoted in part", () => {
  test.each(STRINGS)("is hidden to the end of its word behind %s", (front) => {
    const lines = PASSWORDS.flatMap(({ masked, written }) =>
      ["", ' && echo "done: "', " 'a b'"].map((tail) => ({
        masked: `RUN ${front} ${masked}${tail}`,
        written: `RUN ${front} ${written}${tail}`,
      }))
    );

    expect(lines.map(({ written }) => redactSecretLines([written]))).toEqual(
      lines.map(({ masked }) => [masked])
    );
  });

  test.each(["# don't wait", "true # it's old", '# the "new way'])(
    "is hidden to the end of its word below %s",
    (comment) => {
      const scripts = PASSWORDS.flatMap(({ masked, written }) =>
        [
          inScript,
          (...lines: string[]) => inDockerfile("RUN <<EOF", ...lines, "EOF"),
        ].map((file) => ({
          masked: file(comment, masked, "echo 'x y' \"z\"").lines,
          written: file(comment, written, "echo 'x y' \"z\""),
        }))
      );

      expect(
        scripts.map(({ written: { lines, mask } }) => mask(lines))
      ).toEqual(scripts.map(({ masked }) => masked));
    }
  );
});
