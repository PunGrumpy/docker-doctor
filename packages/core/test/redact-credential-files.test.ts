import { describe, expect, test } from "bun:test";

import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { cpuMilliseconds } from "./cpu-time";

// Each `·` is where the credential goes. It is long enough for a private key.
const VALUE = "fakevalue1fakevalue1";

const COMMANDS = [
  `RUN echo '{"auths":{"ghcr.io":{"auth":"·"}}}' > ~/.docker/config.json`,
  String.raw`RUN echo "{\"identitytoken\": \"·\"}" > ~/.docker/config.json`,
  `RUN echo '{"user": "me", "password" : "·"}' > /app/config.json`,
  `RUN echo "<id>x</id><password>·</password>" > ~/.m2/settings.xml`,
  String.raw`RUN printf '[default]\nregion = x\naws_secret_access_key = ·\n' > ~/.aws/credentials`,
  `RUN echo 'username = me' && echo 'password = ·' >> ~/.pypirc`,
  "RUN echo machine git.test login me password · > ~/.netrc",
  String.raw`RUN printf "user: me\npassword: ·\n" > /app/config.yml`,
  String.raw`RUN printf "machine git.test\nlogin me\npassword ·\n" > ~/.netrc`,
  "RUN echo '-----BEGIN RSA PRIVATE KEY-----·-----END RSA PRIVATE KEY-----'",
];

describe("a credential file that a Dockerfile writes", () => {
  test.each(COMMANDS)("hides the credential in %s", (command) => {
    expect(redactSecretLines([command.replace("·", VALUE)])).toEqual([
      command.replace("·", "***"),
    ]);
  });

  test("hides a private key with its line breaks", () => {
    const [begin, end] = ["BEGIN", "END"].map(
      (edge) => `-----${edge} RSA PRIVATE KEY-----`
    );

    expect(
      redactSecretLines([
        String.raw`RUN echo "${begin}\n${VALUE}\n${end}" > ~/.ssh/id_rsa`,
      ])
    ).toEqual([`RUN echo "${begin}***${end}" > ~/.ssh/id_rsa`]);
  });

  test("hides the credentials in a heredoc", () => {
    expect(
      redactSecretLines([
        "COPY <<EOF /root/.ssh/id_ed25519",
        "-----BEGIN OPENSSH PRIVATE KEY-----",
        VALUE,
        VALUE,
        "-----END OPENSSH PRIVATE KEY-----",
        "EOF",
        "COPY <<EOF /root/.netrc",
        "machine git.test",
        "  login me",
        `  password ${VALUE}`,
        "EOF",
        "COPY <<EOF /root/.aws/credentials",
        "[default]",
        `aws_secret_access_key = ${VALUE}`,
        `password = '${VALUE}'`,
        "EOF",
        "RUN <<EOF",
        "password = open(path)",
        "password is required",
        "EOF",
      ])
    ).toEqual([
      "COPY <<EOF /root/.ssh/id_ed25519",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "***",
      "",
      "-----END OPENSSH PRIVATE KEY-----",
      "EOF",
      "COPY <<EOF /root/.netrc",
      "machine git.test",
      "  login me",
      "  password ***",
      "EOF",
      "COPY <<EOF /root/.aws/credentials",
      "[default]",
      "aws_secret_access_key = ***",
      "password = ***",
      "EOF",
      "RUN <<EOF",
      "password = ***",
      "password is required",
      "EOF",
    ]);
  });

  test.each([
    `RUN echo '{"auth":"$AUTH","password":"\${PW}"}' > config.json`,
    `RUN echo '{"tokens": "10", "user": "me"}' > config.json`,
    "RUN echo '<password></password><id>x</id>' > settings.xml",
    'RUN [ "$TOKEN" = "abc" ] && echo same',
    "RUN echo machine git.test login me password $PW > ~/.netrc",
    String.raw`RUN echo "-----BEGIN PRIVATE KEY-----\n$KEY\n-----END PRIVATE KEY-----"`,
    "RUN test -n password -a x = y",
  ])("leaves %s as written", (line) => {
    expect(redactSecretLines([line])).toEqual([line]);
  });
});

describe("the scan for credential files on a long line", () => {
  test.each([
    '"a" ',
    '"a":"',
    "<a>",
    "a  ",
    "a = ",
    "a = '",
    "password a\n",
    "login a password ",
    "login ",
    "-----BEGIN PRIVATE KEY-----",
  ])("reads %j 20,000 times in linear time", (unit) => {
    const milliseconds = cpuMilliseconds(() => {
      redactSecrets(unit.repeat(20_000));
    });

    expect(milliseconds).toBeLessThan(2000);
  });

  test("reads a key header that never ends in linear time", () => {
    const header = `-----BEGIN ${"PRIVATE KEY ".repeat(20_000)}`;

    const milliseconds = cpuMilliseconds(() => {
      expect(redactSecrets(header)).toBe(header);
    });

    expect(milliseconds).toBeLessThan(2000);
  });
});
