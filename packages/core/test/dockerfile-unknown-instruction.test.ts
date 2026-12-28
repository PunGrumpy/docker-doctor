import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";

const LINES = [
  "ARG BASE=node:22",
  "FROM $BASE AS build",
  "WORKDIR /app",
  "COPY . .",
  "RUN npm ci",
  "FROM $BASE",
  "COPY --from=build /app /app",
  "USER node",
  'CMD ["node", "server.js"]',
];

const CANARY = "canary7f3a9c";

const parseErrorOf = (content: string): ParseError | null => {
  try {
    parseDockerfile(content, "svc/Dockerfile");
  } catch (error) {
    if (error instanceof ParseError) {
      return error;
    }

    throw error;
  }

  return null;
};

const withLine = (index: number, line: string): string =>
  LINES.toSpliced(index, 0, line).join("\n");

// Every line of the sample with one letter of its keyword left out.
const misspelled = LINES.flatMap((line, index) => {
  const [keyword = ""] = line.split(" ", 1);

  return Array.from(keyword, (_letter, letter) => ({
    content: LINES.with(
      index,
      line.slice(0, letter) + line.slice(letter + 1)
    ).join("\n"),
    line: index + 1,
    name: `${keyword} without letter ${letter + 1} on line ${index + 1}`,
  }));
});

describe("an instruction BuildKit does not know", () => {
  test("the sample parses", () => {
    expect(parseDockerfile(LINES.join("\n"))).toHaveLength(LINES.length);
  });

  test.each(misspelled)("$name is rejected", ({ content, line }) => {
    expect(parseErrorOf(content)?.message).toContain(
      `line ${line} does not start with`
    );
  });

  test.each([
    `${CANARY}==`,
    `${CANARY} --token ${CANARY}`,
    `USER=${CANARY}`,
    `USER\u00A0${CANARY}`,
    `"USER" ${CANARY}`,
    `["${CANARY}"]`,
    `&& echo ${CANARY}`,
    `-y ${CANARY}`,
    `'${CANARY}'`,
    `| tee ${CANARY}`,
    `_${CANARY}`,
  ])("the message does not quote the line %s", (line) => {
    for (let index = 0; index <= LINES.length; index += 1) {
      const message = parseErrorOf(withLine(index, line))?.message;

      expect(message).toContain(`line ${index + 1} does not start with`);
      expect(message).not.toContain(CANARY);
    }
  });

  test("the first unknown line is reported", () => {
    const content = ["FROM node:22", "one", "RUN true", "two"].join("\n");

    expect(parseErrorOf(content)?.message).toContain(
      "line 2 does not start with"
    );
  });

  test.each(["\\", "\\\n", " \\ \t\n\n# end\n", "\u00A0\\"])(
    "a file that ends in %j ends in an instruction without a keyword",
    (end) => {
      const content = `${LINES.join("\n")}\n${end}`;

      expect(parseErrorOf(content)?.message).toContain(
        `line ${LINES.length + 1} does not start with`
      );
      expect(parseDockerfile(content, "Dockerfile.md")).toHaveLength(
        LINES.length
      );
    }
  );

  test.each(["\\", "\\\n\\\n", "\\\n\n# end"])(
    "a last instruction that ends in %j is read",
    (end) => {
      const instructions = parseDockerfile(`${LINES.join("\n")} ${end}`);

      expect(instructions).toHaveLength(LINES.length);
      expect(instructions.at(-1)?.args).toBe('["node", "server.js"]');
    }
  );

  test("a continued unknown instruction is reported at its first line", () => {
    const content = ["FROM node:22", "RN npm ci \\", "  && true"].join("\n");

    expect(parseErrorOf(content)?.message).toContain(
      "line 2 does not start with"
    );
  });

  // BuildKit joins these to one line that starts with `RUNUSER` or the like.
  test.each([
    ["RUN\\\nUSER node", 1],
    ["LABEL\\\n\n# note\nUSER node \\\n", 1],
    ["RUN\\\nRUN x \\\nCOPY a b \\\n", 1],
    ["ARG\\\nFROM node:22\nUSR root", 1],
    ["# escape=`\n\nFROM`\nARG BASE=1", 3],
    ["RUN\\\nRUN <<EOF\nUSER node\nEOF", 1],
  ])(
    "a keyword cut off from the next one is rejected in %j",
    (content, line) => {
      expect(parseErrorOf(content)?.message).toContain(
        `line ${line} does not start with`
      );
    }
  );

  // A line that starts with one of these words is a line of a template. It is
  // none when it goes on from the line above it.
  test.each(["@types/node", "$HOME", "<a.txt", "{a,b}", "%s", "__init__.py"])(
    "a continued unknown instruction may have %s in its second line",
    (word) => {
      for (const lines of [
        ["RN npm ci \\", `  ${word}`],
        ["USR root", "RN npm ci \\", `  ${word}`],
      ]) {
        expect(
          parseErrorOf([...LINES, ...lines].join("\n"))?.message
        ).toContain(`line ${LINES.length + 1} does not start with`);
      }
    }
  );
});

describe("a file BuildKit does not read as it stands", () => {
  test.each([
    "{{ extra_steps }}",
    "{% if dev %}",
    "{# a comment #}",
    "<% if dev %>",
    "@EXTRA_STEPS@",
    "%%EXTRA_STEPS%%",
    "__EXTRA_STEPS__",
    "$EXTRA_STEPS",
    `\${EXTRA_STEPS}`,
    "%EXTRA_STEPS%",
    "%{ if dev ~}",
    "% if dev:",
    "@[if DEV]@",
    "{{.Foo",
    "<STEPS>",
    "@@STEPS@@",
    "$INSTALL_CMD git",
    `\${EXTRA_STEPS:-}`,
    `\${A}\${B}`,
  ])("a template with the line %s keeps its other instructions", (line) => {
    for (let index = 0; index <= LINES.length; index += 1) {
      const template = `${withLine(index, line)}\nnpm run build`;

      expect(parseDockerfile(template)).toHaveLength(LINES.length);
    }
  });

  // The unknown lines of these come from a tag in a line above them.
  test.each([
    [
      "a tag line in a RUN",
      ["RUN apk add \\", "{% if dev %}", "  curl \\", "{% endif %}", "  && ls"],
    ],
    [
      "a tag line that ends a RUN",
      [
        "RUN set -eux; \\",
        "{{ if slim then ( -}}",
        "\tapt-get update; \\",
        '{{ ) else "" end -}}',
        "\tapt-get install -y curl",
      ],
    ],
    ["a tag that an ENV leaves open", ['ENV A="{{', "  .version", '}}"']],
    ["a filter below its value", ["RUN echo {{.Foo", "  | trim}}"]],
    ["a block that a RUN leaves open", ["RUN echo {%", "  if dev %} a"]],
    ["a tag that a LABEL leaves open", ["LABEL a=<%=", "version %>"]],
    [
      "a tag line of Terraform in a RUN",
      ["RUN apk add \\", "%{ if dev ~}", "  curl \\", "%{ endif ~}", "  git"],
    ],
  ])("a template with %s is not refused", (_name, lines) => {
    for (let index = 0; index <= LINES.length; index += 1) {
      const template = LINES.toSpliced(index, 0, ...lines).join("\n");

      expect(parseErrorOf(template)).toBeNull();
    }
  });

  test.each([
    "template",
    "tmpl",
    "j2",
    "erb",
    "ftl",
    "in",
    "TPL",
    "tftpl",
    "debian-template",
    "web_TMPL",
  ])(
    "a file named Dockerfile.%s is a template whatever its lines hold",
    (extension) => {
      const file = `svc/Dockerfile.${extension}`;
      const content = withLine(5, `"\${SUPPORTED_ARCH[@]}"`);
      const instructions = parseDockerfile(content, file);
      const findings = runDockerfileRules(instructions, file, []);

      expect(instructions).toHaveLength(LINES.length);
      expect(
        fingerprintDiagnostics(findings, { [file]: content })
      ).toHaveLength(findings.length);
      expect(findings).not.toEqual([]);
    }
  );

  test.each(["arm64-m4", "built-in", "linux-vm", "sign_in", "templates"])(
    "a file named Dockerfile.%s is no template",
    (extension) => {
      const content = withLine(5, "USR root");

      expect(() => parseDockerfile(content, `Dockerfile.${extension}`)).toThrow(
        "line 6 does not start with"
      );
    }
  );

  test.each([
    ["a tag that ends in its instruction", ["RUN docker info -f '{{.ID}}'"]],
    ["a tag in a heredoc", ["COPY <<EOF /a", "{{ if x }}", "{%", "EOF"]],
    ["a tag in a comment", ["# {{ version }}", "# {% raw %}", "#{{"]],
    ["a shell line that starts with a dollar", ["RUN a && \\", "  $CMD b"]],
    ["a shell pattern", [`RUN echo \${A%%B} \${C%%D}`]],
    ["a format in braces", ['RUN printf "{%s}" x', "RUN date +'<%Y'"]],
    ["a format of Docker", ["RUN docker ps --format \\", "  {{.ID}}"]],
    ["a format of curl", ["RUN curl -w \\", "  %{http_code} example.com"]],
    ["two braces in quotes", ["RUN grep -q '{{' /a", "RUN sed 's/{{/</' /a"]],
  ])("%s makes no template", (_name, lines) => {
    const content = [...LINES, ...lines, "USR root"].join("\n");

    expect(parseErrorOf(content)?.message).toContain(
      `line ${LINES.length + lines.length + 1} does not start with`
    );
  });

  test.each([
    ["devthefuture/dockerfile-x", true],
    ["docker/dockerfile", false],
    ["docker/dockerfile-upstream:master-labs", false],
    ["docker.io/docker/dockerfile:1", false],
    ["mirror.example.com:5000/docker/dockerfile:1 some options", false],
  ])(
    "with # syntax=%s an unknown instruction is kept out: %p",
    (syntax, ok) => {
      const content = `# syntax=${syntax}\n${withLine(2, "INCLUDE ./common")}`;

      expect(parseErrorOf(content) === null).toBe(ok);
      expect(
        parseErrorOf(`// syntax=${syntax}\n${LINES.join("\n")}`) === null
      ).toBe(ok);
    }
  );

  // The scan cannot tell a mistake in a Dockerfile from the text around one.
  test.each(["adoc", "html", "markdown", "md", "mdx", "rst", "TXT"])(
    "a document named Dockerfile.%s keeps its instructions",
    (extension) => {
      for (const line of ["USR root", "- pin the tag", "Build it.", "</pre>"]) {
        for (let index = 0; index <= LINES.length; index += 1) {
          expect(
            parseDockerfile(withLine(index, line), `Dockerfile.${extension}`)
          ).toHaveLength(LINES.length);
        }
      }
    }
  );

  test.each([
    ["It runs as root:\\", "Dockerfile.md"],
    ["US \\", "Dockerfile.md"],
    ["use\\", "Dockerfile.md"],
    ["a\\", "Dockerfile.j2"],
    ["e\\\nn\\", "Dockerfile.md"],
    ["%%PACKAGES%%\\", "Dockerfile.debian-template"],
    ["include(`base.m4')\\", "Dockerfile.m4"],
    ["{{ extra }}\\", "Dockerfile"],
    ["listen 80;\\", "dockerfile.site"],
  ])("%j in %s takes no instruction with it", (line, file) => {
    const content = `USER node\n${line}\nUSER root`;
    const last = content.split("\n").length;

    expect(parseDockerfile(content, file)).toEqual([
      { args: "node", instruction: "USER", line: 1, raw: "USER node" },
      { args: "root", instruction: "USER", line: last, raw: "USER root" },
    ]);
  });

  test.each([
    ["use\\\nUSER\\\n root", "Dockerfile.md"],
    ["a\\\nUSER \\\nroot", "Dockerfile.j2"],
    ["# escape=`\nuse`\nUSER`\n root", "Dockerfile.md"],
  ])(
    "%j in %s keeps an instruction cut off at its keyword",
    (content, file) => {
      expect(
        parseDockerfile(content, file).map(({ args, instruction }) => ({
          args,
          instruction,
        }))
      ).toEqual([{ args: "root", instruction: "USER" }]);
    }
  );

  test("a frontend's own instruction takes no instruction with it", () => {
    const content = "# syntax=a/b\nFROM a\nINCLUDE x\\\nUSER root";

    expect(parseDockerfile(content).at(-1)?.instruction).toBe("USER");
  });

  test.each([
    ["\\\nFROM a\nUSER root", 3],
    ["FR\\\nOM a\nUSER root", 3],
    ["FROM a\nUS\\\nER root", 2],
    ["FROM a\n\\\nU\\\nse\\\nr\\\n root", 3],
    ["FROM a\nUSER\\\n\troot", 2],
  ])("%j in a document has its split keyword", (content, line) => {
    const instructions = parseDockerfile(content, "Dockerfile.txt");

    expect(instructions.map(({ instruction }) => instruction)).toEqual([
      "FROM",
      "USER",
    ]);
    expect(instructions[1]?.args).toBe("root");
    expect(instructions[1]?.line).toBe(line);
  });

  test("an instruction in a document goes on after a backslash", () => {
    const content = "FROM node:22\nRUN npm ci && \\\n  USR x && \\\n  ls";

    expect(parseDockerfile(content, "Dockerfile.md")[1]?.args).toBe(
      "npm ci && USR x && ls"
    );
  });

  test("a file with no known instruction has nothing to scan", () => {
    expect(parseDockerfile("TODO: write this\nsoon\n")).toEqual([]);
  });

  // Files of other programs, each with a line that starts with a keyword.
  test.each([
    ["user nginx;\nworker_processes 1;", "dockerfile.site"],
    ["[section]\nenv = prod", "dockerfile.settings"],
    ["from typing import Any\ndef parse(): ...", "dockerfile.pyi"],
    ["arg = 1\nprint(arg)", "svc/Dockerfile.starlark"],
    ["title\nFROM t\nselect 1", "Dockerfile.query"],
    [`snippet from\n\tFROM \${1:image}`, "dockerfile.snippets"],
    ["IMAGE = node\nENV = prod", "dockerfile.vars"],
    ["user nginx;\nSSL on;", "dockerfile.site"],
    ["USAGE\n  run make image", "dockerfile.usage"],
    ["NAME\n  dockerfile - build\nCOPY src dest", "Dockerfile.help"],
    ["AS\nADD\nARG\nCMD", "dockerfile.words"],
    ["for f in *; do\nrun $f\ndone", "dockerfile.inc"],
    ["FOR building:\n  run make image", "dockerfile.usage"],
    ["FORM action\nuser nginx;", "dockerfile.site"],
    ["OR active = 1\nFROM users", "dockerfile.query"],
    ["FOR https://example.com\nrun make", "dockerfile.usage"],
    ["OR key:value\nFROM users", "dockerfile.query"],
    ["RUN\\\nUSER node", "Dockerfile.txt"],
    ["RUN\\\nUSER node", "Dockerfile.j2"],
  ])("%j in %s is not refused", (content, file) => {
    expect(() => parseDockerfile(content, file)).not.toThrow();
  });

  test.each([
    ["USER nginx\nworker_processes 1;", "Dockerfile", 2],
    ["USER nginx\nworker_processes 1;", "svc/web.Dockerfile", 2],
    ["FROM nginx\nworker_processes 1;", "svc/Dockerfile.web", 2],
    ["ARG A\nworker_processes 1;", "DOCKERFILE.web.prod", 2],
    ["FRMO nginx:1.27\nRUN true\nUSER root", "Dockerfile.prod", 1],
    ["FROMS a/b as c\nUSER root", "Dockerfile.prod", 1],
    ["FRMO --platform=linux/amd64 a:1 AS b\nUSER root", "Dockerfile.prod", 1],
    ["FORM --platform=$P a/b\nUSER root", "Dockerfile.prod", 1],
    ["AG BASE=nginx\nFROM $BASE", "Dockerfile.prod", 1],
    ["ARGS BASE=nginx\nFROM $BASE", "Dockerfile.prod", 1],
    ["RG BASE=nginx\nFROM $BASE", "Dockerfile.prod", 1],
    ["FRMO \\\n  nginx:1.27\nUSER root", "Dockerfile.prod", 1],
    ["FRMO --platform=$P \\\n  a/b\nUSER root", "Dockerfile.prod", 1],
    ["AG \\\n  BASE=nginx\nFROM $BASE", "Dockerfile.prod", 1],
    ["USR app \\\nUSER root", "Dockerfile", 1],
    ["RUN\\\nUSER node", "Dockerfile.prod", 1],
    ["LABEL\\\n\n# note\nUSER node", "svc/Dockerfile.dev", 1],
    ["# escape=`\n\nARG`\nFROM node:22", "Dockerfile.prod", 3],
  ])("%j in %s is refused", (content, file, line) => {
    expect(() => parseDockerfile(content, file)).toThrow(
      `line ${line} does not start with`
    );
  });
});
