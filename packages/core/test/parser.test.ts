import { describe, test, expect, spyOn } from "bun:test";

import { ParseError } from "../src/errors";
import { parseCompose, readComposeFile } from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { cpuNow } from "./cpu-time";

describe("Dockerfile Parser", () => {
  test("should parse simple Dockerfile instruction", () => {
    const content = `
      FROM node:22-alpine
      WORKDIR /app
      COPY . .
      RUN npm install
      CMD ["node", "index.js"]
    `;

    const insts = parseDockerfile(content);
    expect(insts).toHaveLength(5);
    expect(insts[0].instruction).toBe("FROM");
    expect(insts[0].args).toBe("node:22-alpine");
    expect(insts[1].instruction).toBe("WORKDIR");
    expect(insts[1].args).toBe("/app");
    expect(insts[2].instruction).toBe("COPY");
    expect(insts[2].args).toBe(". .");
    expect(insts[3].instruction).toBe("RUN");
    expect(insts[3].args).toBe("npm install");
    expect(insts[4].instruction).toBe("CMD");
    expect(insts[4].args).toBe('["node", "index.js"]');
  });

  test("should handle multi-line instructions", () => {
    const content = `
      RUN apt-get update && \\
          apt-get install -y curl && \\
          rm -rf /var/lib/apt/lists/*
    `;

    const insts = parseDockerfile(content);
    expect(insts).toHaveLength(1);
    expect(insts[0].instruction).toBe("RUN");
    expect(insts[0].args).toBe(
      "apt-get update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*"
    );
  });

  test("rejects a line that is not an instruction", () => {
    const content = `
      FROM node:22
      this is not an instruction
    `;

    expect(() => parseDockerfile(content)).toThrow(ParseError);
    expect(() => parseDockerfile(content)).toThrow("line 3");
  });

  test("accepts lowercase instructions", () => {
    const parsed = parseDockerfile(`
      from node:22
      run echo hi
    `);

    expect(parsed).toHaveLength(2);
    expect(parsed[0].instruction).toBe("FROM");
    expect(parsed[1].instruction).toBe("RUN");
  });

  test("parses heredoc bodies into the owning instruction", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN <<EOF
apt-get update
apt-get install -y curl
EOF
USER node
    `);

    expect(parsed).toHaveLength(3);
    expect(parsed[0].instruction).toBe("FROM");
    expect(parsed[1].instruction).toBe("RUN");
    expect(parsed[1].args).toContain("apt-get install -y curl");
    expect(parsed[2].instruction).toBe("USER");
  });

  test("does not treat heredoc body lines as instructions", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN <<EOF
USER root
EOF
    `);

    expect(parsed).toHaveLength(2);
    expect(parsed.some((i) => i.instruction === "USER")).toBe(false);
  });

  test("handles quoted and dash heredoc delimiters", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN <<-'EOT'
echo hello
EOT
    `);

    expect(parsed).toHaveLength(2);
    expect(parsed[1].args).toContain("echo hello");
  });

  test("preserves heredoc body in raw", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN <<EOF
echo hello
EOF
    `);

    expect(parsed[1].raw).toContain("echo hello");
  });

  test("keeps comment lines inside a continuation out of raw and args", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN apt-get update && apt-get install -y \\
  curl \\
  # tools below are build-only
  git \\
  tmux
    `);

    expect(parsed).toHaveLength(2);
    expect(parsed[1].args).toBe(
      "apt-get update && apt-get install -y curl git tmux"
    );
    expect(parsed[1].raw).not.toContain("build-only");
  });

  test("keeps comment-looking lines inside a heredoc body in raw", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN <<EOF
# this is shell content, not a Dockerfile comment
echo hello
EOF
    `);

    expect(parsed[1].raw).toContain("# this is shell content");
  });

  test("handles CRLF line endings", () => {
    const parsed = parseDockerfile("FROM node:22\r\nUSER node\r\n");
    expect(parsed).toHaveLength(2);
    expect(parsed[1].instruction).toBe("USER");
  });

  test("does not treat shell arithmetic << as a heredoc opener", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN echo $((1<<3))
USER node
LABEL a=b
CMD ["node"]
    `);

    expect(parsed).toHaveLength(5);
    expect(parsed.some((i) => i.instruction === "USER")).toBe(true);
  });

  // BuildKit takes the rest of the word after `<<` as the delimiter.
  test.each([
    ["RUN echo $((1 << 3))", "3))"],
    ["RUN cat <<EOF>/etc/motd", "EOF>/etc/motd"],
    ["RUN cat <<EOF; echo done", "EOF;"],
    ["RUN (cat <<EOF)", "EOF)"],
  ])("rejects %s without a line %s", (run, delimiter) => {
    const content = `FROM node:22\n${run}\nhello\nEOF\nUSER node\n`;

    expect(() => parseDockerfile(content)).toThrow(ParseError);
    expect(() => parseDockerfile(content)).toThrow(
      "Unterminated heredoc: the one opened on line 2 never closes."
    );
    expect(
      parseDockerfile(content.replace("\nEOF\n", `\n${delimiter}\n`))
    ).toHaveLength(3);
  });

  test("does not treat a here-string <<< as a heredoc opener", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN grep foo <<< "bar"
USER node
    `);

    expect(parsed).toHaveLength(3);
    expect(parsed.some((i) => i.instruction === "USER")).toBe(true);
  });

  test("handles multiple heredocs opened on one COPY line, closed in FIFO order", () => {
    const parsed = parseDockerfile(`
FROM node:22
COPY <<F1 <<F2 /dest/
body one
F1
body two
F2
USER node
    `);

    expect(parsed).toHaveLength(3);
    expect(parsed[1].instruction).toBe("COPY");
    expect(parsed[1].args).toContain("body one");
    expect(parsed[1].args).toContain("body two");
    expect(parsed.some((i) => i.instruction === "USER")).toBe(true);
  });

  test("does not treat << on non-heredoc instructions as a heredoc opener", () => {
    const parsed = parseDockerfile(`
FROM node:22
ENV DOC="a<<b"
USER node
    `);

    expect(parsed).toHaveLength(3);
    expect(parsed.some((i) => i.instruction === "USER")).toBe(true);
  });

  test("ignores a heredoc-looking << inside a quoted string", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN echo "see <<EOF for details"
USER node
    `);

    expect(parsed).toHaveLength(3);
    expect(parsed.some((i) => i.instruction === "USER")).toBe(true);
  });

  test("still opens a quoted-delimiter heredoc", () => {
    const parsed = parseDockerfile(`
FROM node:22
RUN <<-'EOT'
echo hello
EOT
USER node
    `);

    expect(parsed).toHaveLength(3);
    expect(parsed[1].instruction).toBe("RUN");
    expect(parsed[1].args).toContain("echo hello");
    expect(parsed[2].instruction).toBe("USER");
  });

  const heredocDelimiterCases = [
    { opener: "<<END-OF-SCRIPT", terminator: "END-OF-SCRIPT" },
    { opener: "<<'END-OF-SCRIPT'", terminator: "END-OF-SCRIPT" },
    { opener: "<<nginx.conf", terminator: "nginx.conf" },
  ];

  test.each(heredocDelimiterCases)(
    "closes a heredoc opened with $opener",
    ({ opener, terminator }) => {
      const insts = parseDockerfile(
        `FROM alpine:3.20\nRUN ${opener}\necho hi\nUSER root\n${terminator}\nUSER 1000\n`
      );

      // The body's USER line is shell text, not an instruction.
      expect(insts.map((inst) => inst.instruction)).toEqual([
        "FROM",
        "RUN",
        "USER",
      ]);
      expect(insts[2].args).toBe("1000");
      expect(insts[2].line).toBe(6);
    }
  );

  test("an indented delimiter does not end a <<EOF heredoc", () => {
    const insts = parseDockerfile(
      'FROM alpine:3.20\nRUN <<EOF\n  EOF\nUSER app\ntrue\nEOF\nCMD ["x"]\n'
    );

    expect(insts.map((inst) => inst.instruction)).toEqual([
      "FROM",
      "RUN",
      "CMD",
    ]);
  });

  test("a tab-indented delimiter ends a <<-EOF heredoc", () => {
    const insts = parseDockerfile(
      "FROM alpine:3.20\nRUN <<-EOF\n\techo hi\n\tEOF\nUSER app\n"
    );

    expect(insts.map((inst) => inst.instruction)).toEqual([
      "FROM",
      "RUN",
      "USER",
    ]);
  });

  test("a space-indented delimiter does not end a <<-EOF heredoc", () => {
    const insts = parseDockerfile(
      "FROM alpine:3.20\nRUN <<-EOF\n  EOF\nUSER app\nEOF\n"
    );

    expect(insts.map((inst) => inst.instruction)).toEqual(["FROM", "RUN"]);
  });

  test("throws ParseError on an unterminated heredoc", () => {
    const content = "FROM node:22\nRUN <<EOF\necho hi\nUSER node\n";
    expect(() => parseDockerfile(content, "svc/Dockerfile")).toThrow(
      ParseError
    );

    try {
      parseDockerfile(content, "svc/Dockerfile");
      throw new Error("expected parseDockerfile to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ParseError);

      if (!(error instanceof ParseError)) {
        throw error;
      }

      expect(error.file).toBe("svc/Dockerfile");
      expect(error.message).toContain("the one opened on line 2 never closes");
    }
  });

  test("a trailing continuation cannot hide an unterminated heredoc", () => {
    expect(() => parseDockerfile("FROM node:22\nRUN <<EOF \\")).toThrow(
      ParseError
    );
  });

  test("a trailing backslash at EOF still emits the instruction", () => {
    const parsed = parseDockerfile("FROM node:22\nRUN echo a \\\n");
    expect(parsed).toHaveLength(2);
    expect(parsed[1].instruction).toBe("RUN");
    // The empty final line is skipped like any blank continuation line, so
    // it adds nothing to args. This test guards against the instruction
    // being dropped at EOF.
    expect(parsed[1].args).toBe("echo a");
  });

  test("keeps a continuation open across a blank line", () => {
    const parsed = parseDockerfile(
      "FROM debian:bookworm-slim\nRUN apt-get update && \\\n\n    apt-get install -y --no-install-recommends curl && \\\n    rm -rf /var/lib/apt/lists/*\n"
    );

    expect(parsed).toHaveLength(2);
    expect(parsed[1].args).toBe(
      "apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*"
    );
    expect(parsed[1].line).toBe(2);
  });

  test("does not turn a keyword-looking continuation line into an instruction", () => {
    const parsed = parseDockerfile(
      "RUN make && \\\n\n    env FOO=bar make install\n"
    );

    expect(parsed).toHaveLength(1);
    expect(parsed[0].instruction).toBe("RUN");
    expect(parsed[0].args).toBe("make && env FOO=bar make install");
  });

  test("still skips blank lines between instructions", () => {
    const parsed = parseDockerfile("FROM x\n\nRUN y\n");
    expect(parsed).toHaveLength(2);
  });
});

describe("Compose Parser", () => {
  test("a YAML error names the position without quoting the source", () => {
    const content =
      "services:\n  app:\n    environment:\n      DB_PASSWORD: PLACEHOLDER_TOKEN_VALUE: x\n";

    try {
      parseCompose(content, "compose.yaml");
      throw new Error("expected parseCompose to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ParseError);

      if (!(error instanceof ParseError)) {
        throw error;
      }

      const { message } = error;
      expect(message).toBe(
        "Nested mappings are not allowed in compact mappings at line 4, column 20"
      );
      expect(message).not.toContain("PLACEHOLDER_TOKEN_VALUE");
    }
  });

  test("Compose merge tags parse without a YAML warning", () => {
    const content = `
services:
  web:
    image: nginx:1.27-alpine
    ports: !reset []
    deploy: !override
      resources:
        limits:
          memory: 256M
`;

    // yaml reports an unknown tag through process.emitWarning, which Node
    // prints to stderr as a YAMLWarning.
    const emitWarning = spyOn(process, "emitWarning");

    try {
      const compose = parseCompose(content, "compose.yaml");

      expect(compose).toEqual({
        services: {
          web: {
            deploy: { resources: { limits: { memory: "256M" } } },
            image: "nginx:1.27-alpine",
          },
        },
      });
      expect(emitWarning).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
    }
  });

  test("!reset removes the value from the file, as Compose drops it", () => {
    const content = `
services:
  web:
    image: !reset null
    restart: !reset
    ports: !reset []
    command: ["serve"]
    environment:
      - A=1
      - !reset B=2
`;

    expect(parseCompose(content, "compose.override.yaml")).toEqual({
      services: {
        web: { command: ["serve"], environment: ["A=1"] },
      },
    });
  });

  test("!override keeps the value it tags", () => {
    const content = `
services:
  web:
    image: !override nginx:1.27-alpine
    environment: !override
      LOG_LEVEL: debug
    ports: !override ["8080:80"]
  worker:
    image: !override
`;

    expect(parseCompose(content, "compose.override.yaml")).toEqual({
      services: {
        web: {
          environment: { LOG_LEVEL: "debug" },
          image: "nginx:1.27-alpine",
          ports: ["8080:80"],
        },
        worker: { image: null },
      },
    });
  });

  test("!reset under a merge key removes the value where the anchor is merged", () => {
    const content = `
x-base: &base
  restart: !reset null
  image: app:1.0
services:
  web:
    <<: *base
  api:
    <<: *base
`;

    const { document, replacedPaths } = readComposeFile(
      content,
      "compose.override.yaml"
    );

    expect(document).toEqual({
      services: {
        api: { image: "app:1.0" },
        web: { image: "app:1.0" },
      },
      "x-base": { image: "app:1.0" },
    });
    // compose-go records the tag at each service that merges the anchor,
    // without the `<<` (loader/reset.go:106-109 and :164-170).
    expect(replacedPaths).toEqual([
      ["x-base", "restart"],
      ["services", "web", "restart"],
      ["services", "api", "restart"],
    ]);
  });

  test("a tag in an inline merge mapping counts at the service that merges it", () => {
    const content = `
services:
  web:
    <<: {restart: !reset null, deploy: !override {replicas: 1}}
    image: app:1.0
`;

    const document = {
      services: { web: { deploy: { replicas: 1 }, image: "app:1.0" } },
    };

    expect(readComposeFile(content, "compose.override.yaml")).toEqual({
      document,
      documents: [document],
      replacedPaths: [
        ["services", "web", "restart"],
        ["services", "web", "deploy"],
      ],
    });
  });

  test("tagged values deep in a file count once each, not once per enclosing key", () => {
    const depth = 20;

    const keys = Array.from(
      { length: depth },
      (_, level) => `${"  ".repeat(level + 1)}l${level}:`
    );

    const resets = Array.from(
      { length: 5001 },
      (_, index) => `${"  ".repeat(depth + 1)}K${index}: !reset`
    );

    const { replacedPaths } = readComposeFile(
      [
        "services:",
        "  web:",
        "    image: app:1.0",
        "x-deep:",
        ...keys,
        ...resets,
      ].join("\n"),
      "compose.override.yaml"
    );

    expect(replacedPaths).toHaveLength(5001);
  });

  test("a tower of aliases over tagged values is refused quickly", () => {
    const levels = Array.from(
      { length: 24 },
      (_, index) =>
        `x${index + 1}: &a${index + 1} {p: *a${index}, q: *a${index}}`
    );

    const content = [
      "x0: &a0 {r: !reset 1, s: !override 2}",
      ...levels,
      "services:\n  web:\n    image: nginx:1.27.3\n    v: *a24",
    ].join("\n");

    const start = cpuNow();

    expect(() => readComposeFile(content, "compose.yaml")).toThrow(ParseError);
    expect(cpuNow() - start).toBeLessThan(1000);
  });

  test("should parse compose yml content", () => {
    const content = `
services:
  web:
    image: node:22
    ports:
      - "3000:3000"
    `;

    const compose = parseCompose(content, "docker-compose.yml");
    expect(compose).toMatchObject({ services: { web: { image: "node:22" } } });
  });

  test("resolves merge keys (<<: *anchor)", () => {
    const content = `
x-base: &base
  restart: always
  deploy:
    resources:
      limits:
        memory: 256M
services:
  web:
    <<: *base
    image: nginx
    `;

    const compose = parseCompose(content, "docker-compose.yml");
    expect(compose).toMatchObject({ services: { web: { restart: "always" } } });
    expect(compose).not.toHaveProperty(["services", "web", "<<"]);
  });

  test("resolves plain aliases (no merge key)", () => {
    const content = `
services:
  a:
    environment: &env
      FOO: "1"
  b:
    environment: *env
    `;

    const compose = parseCompose(content, "docker-compose.yml");
    expect(compose).toMatchObject({
      services: { b: { environment: { FOO: "1" } } },
    });
  });
});
