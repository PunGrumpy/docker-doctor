import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const SECRET = "Hunter2Hunter2";

const report = (lines: string[]) =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []);

const messagesOf = (lines: string[], rule: string) =>
  report(lines)
    .filter((diagnostic) => diagnostic.rule === rule)
    .map(({ message }) => message);

describe("a heredoc body stays out of finding messages", () => {
  test("prefer-copy-over-add quotes only the ADD line", () => {
    const lines = [
      "FROM debian:12-slim",
      "ADD <<EOF /etc/app/config.yml",
      "database:",
      `  password: ${SECRET}`,
      "EOF",
    ];

    expect(messagesOf(lines, "docker-doctor/prefer-copy-over-add")).toEqual([
      "ADD instruction used for regular files: '<<EOF /etc/app/config.yml'. COPY is simpler and less prone to magic side effects.",
    ]);
    expect(JSON.stringify(report(lines))).not.toContain(SECRET);
  });

  test("order-layers quotes only the RUN line", () => {
    const lines = [
      "FROM node:22-slim",
      "COPY . .",
      "RUN <<EOF",
      `export PASSWORD=${SECRET}`,
      "npm i",
      "EOF",
    ];

    expect(messagesOf(lines, "docker-doctor/order-layers")).toEqual([
      "Running package installation command '<<EOF' after copying application files (at line 2). This invalidates the cache on any code changes.",
    ]);
    expect(JSON.stringify(report(lines))).not.toContain(SECRET);
  });

  test("avoid-dev-dependencies quotes only the RUN line", () => {
    const lines = [
      "FROM node:22-slim",
      "COPY package.json .",
      "RUN npm ci && cat <<EOF > /etc/app/config.yml",
      "database:",
      `  password: ${SECRET}`,
      "EOF",
    ];

    expect(messagesOf(lines, "docker-doctor/avoid-dev-dependencies")).toEqual([
      "Running package install 'npm ci && cat <<EOF > /etc/app/config.yml' in the final stage without omitting devDependencies.",
    ]);
    expect(JSON.stringify(report(lines))).not.toContain(SECRET);
  });

  test("no rule quotes a body line of ADD, COPY or RUN", () => {
    const markers = ["MarkerAddBody", "MarkerCopyBody", "MarkerRunBody"];

    const messages = report([
      "FROM node:22-slim",
      "ADD <<EOF /etc/add.txt",
      markers[0],
      "EOF",
      "COPY <<EOF /etc/copy.txt",
      markers[1],
      "EOF",
      "COPY . .",
      "RUN <<EOF",
      `echo ${markers[2]}`,
      "npm install",
      "apt-get update && apt-get install -y curl",
      "EOF",
    ]).map(({ message }) => message);

    expect(messages.length).toBeGreaterThan(0);

    for (const marker of markers) {
      expect(messages.join("\n")).not.toContain(marker);
    }
  });

  test("an instruction without a heredoc is quoted in full", () => {
    expect(
      messagesOf(
        ["FROM debian:12-slim", "ADD config.yml /etc/app/config.yml"],
        "docker-doctor/prefer-copy-over-add"
      )
    ).toEqual([
      "ADD instruction used for regular files: 'config.yml /etc/app/config.yml'. COPY is simpler and less prone to magic side effects.",
    ]);
  });
});
