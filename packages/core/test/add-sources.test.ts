import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const reports = (rule: string, args: string): boolean =>
  runDockerfileRules(
    parseDockerfile(`FROM alpine:3.20\nADD ${args}`),
    "Dockerfile",
    []
  ).some((finding) => finding.rule === `docker-doctor/${rule}`);

describe("prefer-copy-over-add with variables in a source", () => {
  test.each([
    `\${JAR_URL} /app.jar`,
    "$JAR_URL /app.jar",
    `"\${JAR_URL}" /app.jar`,
    `["\${JAR_URL}", "/app.jar"]`,
    `\${BASE}/app.txt /app.txt`,
    "rootfs-$ARCHIVE /",
    `rootfs.\${EXT} /`,
    `rootfs.\${EXT:-\${DEFAULT_EXT}} /`,
    `app.txt \${JAR_URL} /opt/`,
    `--unpack=false \${JAR_URL} /app.jar`,
  ])("ADD %s is clean, since COPY may not do the same", (args) => {
    expect(reports("prefer-copy-over-add", args)).toBe(false);
  });

  test.each([
    `app-\${VERSION}.txt /`,
    "app-$VERSION/app.jar /",
    "app.txt $DEST",
    `--unpack=false rootfs.\${EXT} /`,
  ])("ADD %s is reported, since COPY does the same", (args) => {
    expect(reports("prefer-copy-over-add", args)).toBe(true);
  });
});

describe("no-add-remote with a Git source pinned in its URL", () => {
  const sha1 = "eb6279e0ad8a10003718656c6867539bd9426ad8";
  const sha256 = sha1.padEnd(64, "0");
  const repo = "https://github.com/dvdksn/buildme.git";

  test.each([
    `${repo}#${sha1} .`,
    `${repo}#${sha256} .`,
    `${repo}#${sha1}:subdir .`,
    `["${repo}#${sha1}", "."]`,
    `git@github.com:dvdksn/buildme.git#${sha1} .`,
    `git@github.com:dvdksn/buildme#${sha1}:subdir .`,
    `${repo}?tag=v1&checksum=${sha1} .`,
    `${repo}?tag=v1&commit=${sha1} .`,
    `${repo}?checksum=eb6279e#v1.0:subdir .`,
    `git@github.com:dvdksn/buildme.git?branch=main&commit=eb6279e .`,
    `${repo}?tag=v1&checksum=\${COMMIT} .`,
  ])("ADD %s is clean, since BuildKit checks the commit", (args) => {
    expect(reports("no-add-remote", args)).toBe(false);
  });

  test.each([
    `${repo} .`,
    `${repo}#v1.0 .`,
    `${repo}#main:${sha1} .`,
    `${repo}#eb6279e .`,
    `${repo}#${sha1}0 .`,
    `${repo}#${sha1.toUpperCase()} .`,
    `${repo}#\${COMMIT} .`,
    `${repo}?tag=v1 .`,
    `${repo}?checksum= .`,
    `${repo}?checksum=v1.0 .`,
    `${repo}?tag=v1#checksum=${sha1} .`,
    `git@github.com:dvdksn/buildme.git#v1.0 .`,
    `https://example.com/file#${sha1} .`,
    `https://example.com/file?checksum=${sha1} .`,
    `https://example.com/file?name=a.git#${sha1} .`,
    `https://example.git#${sha1} .`,
    `${repo}#${sha1} https://example.com/file .`,
  ])("ADD %s is reported, since nothing pins the content", (args) => {
    expect(reports("no-add-remote", args)).toBe(true);
  });
});

describe("no-add-remote with a heredoc source", () => {
  const body = "curl it\nhttps://example.com/tool /opt/\nEOF";

  test("ignores a URL in the heredoc body", () => {
    expect(reports("no-add-remote", `<<EOF /x\n${body}`)).toBe(false);
  });

  test("reports a URL next to the heredoc", () => {
    expect(
      reports("no-add-remote", `<<EOF https://example.com/tool /opt/\n${body}`)
    ).toBe(true);
  });
});

describe("no-add-remote with an empty --checksum", () => {
  test.each([
    "--checksum= https://example.com/tool.tgz /opt/",
    `--checksum="" https://example.com/tool.tgz /opt/`,
  ])("ADD %s is reported, since there is nothing to verify", (args) => {
    expect(reports("no-add-remote", args)).toBe(true);
  });
});

const messages = (dockerfile: string): string[] =>
  runDockerfileRules(parseDockerfile(dockerfile), "Dockerfile", [])
    .filter((finding) => finding.rule === "docker-doctor/no-add-remote")
    .map((finding) => `${finding.line} ${finding.message}`);

describe("no-add-remote with a source a build argument holds", () => {
  test("names the URL that an ARG in the stage gives the source", () => {
    expect(
      messages(
        `FROM alpine:3.20\nARG URL=https://example.com/c.tgz\nADD \${URL} /c/`
      )
    ).toEqual([
      `3 ADD instruction downloads '\${URL}', which resolves to 'https://example.com/c.tgz' by default, without --checksum, so nothing verifies its content.`,
    ]);
  });

  test.each([
    "ARG URL=https://example.com/c.tgz\nFROM alpine:3.20\nARG URL\nADD $URL /c/",
    `FROM alpine:3.20\nADD \${URL:-https://example.com/c.tgz} /c/`,
    `FROM alpine:3.20\nARG HOST=example.com\nARG URL=https://\${HOST}/c.tgz\nADD $URL /c/`,
    `FROM alpine:3.20 AS fetch\nARG URL=https://example.com/c.tgz\nFROM fetch\nADD \${URL} /c/`,
  ])("reports %p", (dockerfile) => {
    expect(messages(dockerfile)).toHaveLength(1);
  });

  test.each([
    `ARG URL=https://example.com/c.tgz\nFROM alpine:3.20\nADD \${URL} /c/`,
    `FROM alpine:3.20\nARG REPO=https://github.com/org/repo.git#eb6279e0ad8a10003718656c6867539bd9426ad8\nADD \${REPO} /src/`,
    `FROM alpine:3.20\nARG URL=https://example.com/c.tgz\nONBUILD ADD \${URL} /c/`,
    `FROM alpine:3.20\nONBUILD ARG URL=https://example.com/c.tgz\nADD \${URL} /c/`,
  ])(
    "accepts %p, where the default is out of scope or pinned",
    (dockerfile) => {
      expect(messages(dockerfile)).toEqual([]);
    }
  );
});
