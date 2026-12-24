import { describe, expect, test } from "bun:test";

import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { createRandom } from "./random";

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
const FRONTS = [
  "don't",
  "it's",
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
  `docker run -e ·API_TOKEN=${FAKE_VALUE} w0rds· app`,
  `sh -c ·curl -u me:${FAKE_VALUE}·`,
  `mysql -p·${FAKE_VALUE} w0rds· db`,
  `login --password ·${FAKE_VALUE} w0rds·`,
  `API_TOKEN=·${FAKE_VALUE} w0rds· ./run`,
  `curl -H ·X-Api-Key: ${FAKE_VALUE} w0rds· https://h.test`,
  `echo ·root:${FAKE_VALUE} w0rds· | chpasswd`,
  `npm set _authToken=·${FAKE_VALUE} w0rds·`,
];

const TAILS = [
  "",
  " as the vendor's page says",
  ", it's old",
  '; tar "a.zip"',
  " 'a b' \"c d\"",
  ' && echo "it\'s"',
];

const FILES: readonly ((text: string) => FileText)[] = [
  (text) => inDockerfile(`# ${text}`),
  (text) => inDockerfile(`RUN true # ${text}`),
  (text) => inDockerfile(`RUN echo ${text}`),
  (text) => inDockerfile("RUN <<EOF", text, "EOF"),
  (text) => inCompose(`    tty: true # ${text}`),
  (text) => inScript(text, "echo 'x y'"),
];

test.each([1, 2, 3, 4])(
  "a quote that opens no string changes no mask behind it, seed %d",
  (seed) => {
    const random = createRandom(seed);

    const pick = <Item>(items: readonly Item[]): Item =>
      items[Math.floor(random() * items.length)];

    const writeCommand = (): string =>
      pick(COMMANDS).replaceAll("·", pick(["'", '"']));

    for (let round = 0; round < 300; round += 1) {
      const front = pick(FRONTS);
      const plain = front.replaceAll(/["']/gu, "_");
      const rest = ` ${writeCommand()} and ${writeCommand()}${pick(TAILS)}`;
      const file = pick(FILES);

      const [shown, expected] = [front, plain].map((start) => {
        const { lines, mask } = file(start + rest);

        return mask(lines).join("\n");
      });

      expect(shown).toBe(expected.replace(plain, () => front));
      expect(shown).not.toContain(FAKE_VALUE);
    }
  }
);
