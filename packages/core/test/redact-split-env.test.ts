import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { GO_SPACES } from "./go-spaces";

// BuildKit joins the lines of an instruction with nothing between them, so a
// line break may sit inside the keyword, the key or the value. The code frame
// has to hide each value that `no-secrets-in-env` reports.
const FAKE_VALUE = "Fk3v4lu3Zq9Xw7";

// As long as a GitHub token.
const FAKE_TOKEN = `ghp_${FAKE_VALUE}${FAKE_VALUE}a1b2c3d4`;

const SECRET_LINES = [
  `ENV DB_PASSWORD=${FAKE_VALUE}`,
  `ENV MODE=prod DB_PASSWORD=${FAKE_VALUE} PORT=80`,
  `ENV DB_PASSWORD ${FAKE_VALUE}`,
  `ENV -- DB_PASSWORD ${FAKE_VALUE}`,
  `ENV DB_PASSWORD="${FAKE_VALUE} ${FAKE_VALUE}"`,
  `ENV DSN="host=db password=${FAKE_VALUE}"`,
  `ENV HEADER="Cookie: a=b; token=${FAKE_VALUE}"`,
  `ENV HEADER='X-Token: a DB_PASSWORD=${FAKE_VALUE} c'`,
  `ENV API_TOKEN "Authorization: Bearer ${FAKE_VALUE}"`,
  `ENV API_TOKEN=https://me:${FAKE_VALUE}@h.example?a=1&token=${FAKE_VALUE}`,
  `ENV LOGIN="curl -u me:${FAKE_VALUE} DB_PASSWORD=${FAKE_VALUE}"`,
  `ENV GET="curl https://h.example/x?a=1 --password ${FAKE_VALUE}" API_TOKEN=${FAKE_VALUE}`,
  `ENV DB_PASSWORD=ab;${FAKE_VALUE} MODE=prod`,
  `ENV DB_PASSWORD=ab&${FAKE_VALUE}|${FAKE_VALUE}`,
  `ENV DB_PASSWORD=ab" ${FAKE_VALUE}"${FAKE_VALUE}`,
  `ENV DSN host=db password=ab;${FAKE_VALUE}`,
  `ENV DSN='host=db password="ab ${FAKE_VALUE}"c'`,
  `ENV DSN="host=db password=" API_TOKEN=${FAKE_VALUE}`,
  `ENV NAME=${FAKE_TOKEN}`,
  `ARG NAME="${FAKE_TOKEN}"`,
  `ONBUILD ENV DB_PASSWORD ${FAKE_VALUE}`,
  `ARG DB_PASSWORD=${FAKE_VALUE}`,
] as const;

// What may stand behind the escape character: blanks, carriage returns, and the
// comment and blank lines that BuildKit drops.
const LINE_ENDS = [
  "\n",
  " \t\n",
  "\r\r\r\n",
  "\n  # note\n",
  "\n\u0085# note\n",
  "\n\n",
] as const;

const ESCAPES = [
  { escapeCharacter: "\\", head: "" },
  { escapeCharacter: "`", head: "# escape=`\n" },
] as const;

interface Escape {
  escapeCharacter: string;
  head: string;
}

// An escape character behind another one continues no line.
const brokenWith = (
  line: string,
  { escapeCharacter, head }: Escape
): string[] =>
  LINE_ENDS.flatMap((lineEnd) =>
    Array.from({ length: line.length - 1 }, (_, index) => index + 1).flatMap(
      (at) =>
        line[at - 1] === escapeCharacter
          ? []
          : [
              `${head}FROM alpine:3.21\n${line.slice(0, at)}${escapeCharacter}${lineEnd}${line.slice(at)}`,
            ]
    )
  );

const brokenAnywhere = (line: string): string[] =>
  ESCAPES.flatMap((directive) => brokenWith(line, directive));

const reportsSecret = (content: string, file = "Dockerfile"): boolean =>
  runDockerfileRules(parseDockerfile(content, file), file, []).some(
    ({ rule }) => rule === "docker-doctor/no-secrets-in-env"
  );

const frameOf = (content: string): string[] =>
  redactSecretLines(content.split(/\r?\n/u));

const PIECE_LENGTH = 5;
const COMMENT_OR_BLANK_RE = /^\p{White_Space}*(?:#.*)?$/u;
const ESCAPE_AT_END_RE = /[\\`]$/u;

// A reader puts the halves of a word back together, so the frame is searched
// with its breaks taken out.
const showsPieceOf = (secret: string, frame: readonly string[]): boolean => {
  const read = frame
    .flatMap((line) =>
      COMMENT_OR_BLANK_RE.test(line)
        ? []
        : [line.trimEnd().replace(ESCAPE_AT_END_RE, "")]
    )
    .join("");

  return Array.from({ length: secret.length - PIECE_LENGTH + 1 }, (_, at) =>
    secret.slice(at, at + PIECE_LENGTH)
  ).some((piece) => read.includes(piece));
};

describe("a secret in an ENV or ARG that a line break splits", () => {
  test.each(SECRET_LINES)("%s is reported and hidden", (line) => {
    const files = brokenAnywhere(line).map((content) => ({
      content,
      frame: frameOf(content),
    }));

    expect(files.filter(({ content }) => !reportsSecret(content))).toEqual([]);

    expect(
      files.filter(({ frame }) => showsPieceOf(FAKE_VALUE, frame))
    ).toEqual([]);

    // The frame numbers its lines, so it has to keep each of them.
    expect(
      files.filter(
        ({ content, frame }) => frame.length !== content.split("\n").length
      )
    ).toEqual([]);
  });

  test.each(ESCAPES)(
    "a quote behind $escapeCharacter ends no value",
    (directive) => {
      const files = brokenWith(
        `ENV DB_PASSWORD="ab${directive.escapeCharacter}" ${FAKE_VALUE}" MODE=prod`,
        directive
      );

      expect(files.filter((content) => !reportsSecret(content))).toEqual([]);

      expect(
        files.filter((content) => showsPieceOf(FAKE_VALUE, frameOf(content)))
      ).toEqual([]);
    }
  );
});

// A line that is no instruction can end in a backslash too. The parser drops it,
// or takes it for the end of a heredoc, and starts the ENV in the next line.
const LINES_ABOVE = [
  { file: "Dockerfile", lines: "{{ extra }} \\\n", name: "a template line" },
  { file: "Dockerfile.md", lines: "Set it: \\\n", name: "a line of text" },
  { file: "Dockerfile.md", lines: "use\\\n", name: "a single word" },
  {
    file: "Dockerfile",
    lines: "RUN cat <<'#'\necho \\\n#\n",
    name: "a heredoc that ends in a comment sign",
  },
  {
    file: "Dockerfile",
    lines: "RUN cat <<'#'\nENV A b \\\n#\n",
    name: "an ENV inside such a heredoc",
  },
  {
    file: "Dockerfile",
    lines: "RUN cat <<'#'\nENV A=\"Cookie: b \\\n#\n",
    name: "a header that a heredoc leaves open",
  },
  {
    file: "Dockerfile",
    lines: "RUN cat <<'#'\nENV A=\"b \\\nENV C=d \\\n#\n",
    name: "a double quote that a heredoc leaves open",
  },
  {
    file: "Dockerfile",
    lines: "RUN cat <<'#'\nENV A='b \\\n#\n",
    name: "a single quote that a heredoc leaves open",
  },
  {
    file: "Dockerfile",
    lines: "{{ it's }} \\\n",
    name: "a quote that a template line leaves open",
  },
] as const;

const KEYWORD_RE = /^(?:ONBUILD )?(?:ENV|ARG) /u;

const brokenBehindKeyword = (line: string): string[] => {
  const start = KEYWORD_RE.exec(line)?.[0].length ?? 0;

  return Array.from(
    { length: line.length - start },
    (_, index) =>
      `${line.slice(0, start + index)}\\\n${line.slice(start + index)}`
  );
};

describe("a split secret below a line that ends in a backslash", () => {
  test.each(LINES_ABOVE)("$name", ({ file, lines }) => {
    const files = SECRET_LINES.flatMap((line) =>
      brokenBehindKeyword(line).map(
        (instruction) => `FROM alpine:3.21\n${lines}${instruction}`
      )
    );

    expect(files.filter((content) => !reportsSecret(content, file))).toEqual(
      []
    );

    expect(
      files.filter((content) => showsPieceOf(FAKE_VALUE, frameOf(content)))
    ).toEqual([]);
  });
});

test.each(LINES_ABOVE)(
  "an ordinary ENV stays as it is below $name",
  ({ lines }) => {
    const ordinary = ["ENV APP_NAME=web \\", "  MODE=prod"];

    expect(
      frameOf(`FROM alpine:3.21\n${lines}${ordinary.join("\n")}`).slice(-2)
    ).toEqual(ordinary);
  }
);

// No rule reads the Dockerfile that a heredoc writes, but the frame shows it
// around a finding.
test.each(SECRET_LINES)("%s is hidden in a heredoc", (line) => {
  const files = [line, ...brokenBehindKeyword(line)].flatMap((instruction) => [
    `COPY <<EOF /Dockerfile\n${instruction}\nEOF`,
    `COPY <<EOF /Dockerfile\n{{ extra }} \\\n${instruction}\nEOF`,
    `COPY <<'#' /Dockerfile\n${instruction} \\\n#\nRUN make`,
  ]);

  expect(
    files.filter((content) => showsPieceOf(FAKE_VALUE, frameOf(content)))
  ).toEqual([]);
});

describe("a split ENV shows all but the value", () => {
  test.each([
    [
      ["ENV DB_SEC\\", `RET ${FAKE_VALUE}`],
      ["ENV DB_SEC\\", "RET ***"],
    ],
    [
      ["ENV DB_SEC\\", `RET=${FAKE_VALUE} MODE=prod \\`, "  PORT=80"],
      ["ENV DB_SEC\\", "RET=*** MODE=prod \\", "  PORT=80"],
    ],
    [
      ["ENV DB_PASSWORD \\", `\uFEFF#${FAKE_VALUE}`],
      ["ENV DB_PASSWORD \\", "***"],
    ],
    [
      ["\uFEFF# note \\", "ARG DB_PASS\\", `WORD=${FAKE_VALUE}`],
      ["\uFEFF# note \\", "ARG DB_PASS\\", "WORD=***"],
    ],
    [
      [
        'ENV DSN="host=db password=\\',
        '" \\',
        `  API_TOKEN=${FAKE_VALUE} \\`,
        "  PORT=80",
      ],
      [
        'ENV DSN="host=db password=\\',
        '" \\',
        "  API_TOKEN=*** \\",
        "  PORT=80",
      ],
    ],
    [
      ["COPY <<EOF /Dockerfile", "ENV DB_SEC\\", `RET=${FAKE_VALUE}`, "EOF"],
      ["COPY <<EOF /Dockerfile", "ENV DB_SEC\\", "RET=***", "EOF"],
    ],
    [
      ["RUN <<EOF", "env MODE=prod ./build \\", "  --level 3", "EOF"],
      ["RUN <<EOF", "env MODE=prod ./build \\", "  --level 3", "EOF"],
    ],
    [
      ["RUN make && \\", "  env API_TOKEN image \\", "  && echo done"],
      ["RUN make && \\", "  env API_TOKEN ***", "  && echo done"],
    ],
    [
      [`ENV --token=ab;${FAKE_VALUE} \\`, "  MODE=prod"],
      ["ENV --token=*** \\", "  MODE=prod"],
    ],
    [
      ["ENV DB_SEC\\", "RET=$FROM_BUILD \\", "  PORT=80"],
      ["ENV DB_SEC\\", "RET=$FROM_BUILD \\", "  PORT=80"],
    ],
    [
      ["{{ extra }} \\", "ENV MODE=prod DB_SEC\\", `RET=${FAKE_VALUE} PORT=80`],
      ["{{ extra }} \\", "ENV MODE=prod DB_SEC\\", "RET=*** PORT=80"],
    ],
    [
      ["{{ extra }} \\", "EN\\", `V DB_SECRET ${FAKE_VALUE}`],
      ["{{ extra }} \\", "EN\\", "V DB_SECRET ***"],
    ],
    [
      ["echo $A \\", "#", "ARG DB_SEC\\", `RET=${FAKE_VALUE}`],
      ["echo $A \\", "#", "ARG DB_SEC\\", "RET=***"],
    ],
    [
      ["ENV DB_PASSWORD=ab\\", "env\\", `${FAKE_VALUE} \\`, "  PORT=80"],
      ["ENV DB_PASSWORD=***", "", " \\", "  PORT=80"],
    ],
    [
      ['ENV H="Cookie: a=b; tok\\', `en=${FAKE_VALUE}" MODE=prod`],
      ['ENV H="Cookie: ***', '" MODE=prod'],
    ],
    [
      ["ENV U=https://h.example/x?tok\\", `en=${FAKE_VALUE} \\`, "  PORT=80"],
      ["ENV U=https://h.example/x?***", " \\", "  PORT=80"],
    ],
  ])("%j", (lines, frame) => {
    expect(redactSecretLines(lines)).toEqual(frame);
  });
});

// The command as the frame shows it in a heredoc and in a Compose file.
const inScripts = (command: readonly string[]): string[][] => [
  redactSecretLines(["RUN <<EOF", ...command, "EOF"]).slice(1, -1),
  redactComposeLines(["    command: |", ...command]).slice(1),
];

// In a script, `env` runs a program, whose name can stand behind a variable's.
describe("an env command in a script", () => {
  test.each([
    'env DB_PASSWORD="$(cat /run/db)" ./start',
    "env --unset API_TOKEN /usr/local/bin/app",
    "env --chdir=/app DB_PASSWORD ./start --port 80",
  ])("%s stays as it is", (command) => {
    expect(inScripts([command])).toEqual([[command], [command]]);
  });

  test("hides a password that it sets", () => {
    const masked = ["env API_TOKEN=*** ./start"];

    expect(inScripts([`env API_TOKEN=${FAKE_VALUE} ./start`])).toEqual([
      masked,
      masked,
    ]);
  });
});

// The shell takes such a line for the rest of the command above it.
describe("a password in a script line that opens with a keyword", () => {
  test.each([
    [
      ["docker login -u me -p \\", `  ENV-${FAKE_VALUE} registry.example`],
      ["docker login -u me -p \\", "  *** registry.example"],
    ],
    [
      ["docker login -u me -p \\", `  ENV\\!${FAKE_VALUE} registry.example`],
      ["docker login -u me -p \\", "  *** registry.example"],
    ],
    [
      ["npm config set _authToken \\", `  ARG\\$${FAKE_VALUE}`],
      ["npm config set _authToken \\", "  ***"],
    ],
    [
      ['export DB_PASSWORD="ab \\', `ENV ${FAKE_VALUE}"`],
      ["export DB_PASSWORD=***", ""],
    ],
    [
      ["echo 'root:ab\\", `ARG ${FAKE_VALUE}' | chpasswd`],
      ["echo 'root:***", "' | chpasswd"],
    ],
    [
      ['export A="b \\', `ENV API_TOKEN=${FAKE_VALUE} \\`, "  C=d"],
      ['export A="b \\', "ENV API_TOKEN=*** \\", "  C=d"],
    ],
  ])("%j is hidden", (command, masked) => {
    expect(inScripts(command)).toEqual([masked, masked]);
  });
});

test("an ENV of the Dockerfile in a Compose file is hidden whole", () => {
  const above = ["      dockerfile_inline: |", "        FROM alpine:3.21"];
  const line = `        ENV DB_PASSWORD=ab;${FAKE_VALUE} MODE=prod`;

  expect(redactComposeLines([...above, line])).toEqual([
    ...above,
    "        ENV DB_PASSWORD=*** MODE=prod",
  ]);
});

// The program that reads the variable takes the blank into the password.
describe("a password with a blank inside a longer value", () => {
  test.each([
    [
      String.raw`ENV DSN="host=db password=\"ab ${FAKE_VALUE}\""`,
      String.raw`ENV DSN="host=db password=***"`,
    ],
    [
      String.raw`ENV DSN="host=db password=ab\ ${FAKE_VALUE}" MODE=prod`,
      String.raw`ENV DSN="host=db password=***" MODE=prod`,
    ],
    [
      `ENV DSN='host=db password="ab ${FAKE_VALUE}" user=app'`,
      "ENV DSN='host=db password=*** user=app'",
    ],
    [
      String.raw`ENV DSN='host=db password="ab\" ${FAKE_VALUE}" user=app'`,
      "ENV DSN='host=db password=***'",
    ],
    [
      `ENV DSN='host=db password=ab" ${FAKE_VALUE}" user=app'`,
      "ENV DSN='host=db password=***'",
    ],
    [
      `ENV DSN='host=db password="ab"" ${FAKE_VALUE}"' MODE=prod`,
      "ENV DSN='host=db password=***' MODE=prod",
    ],
    [
      `ENV DSN host=db password=ab' ${FAKE_VALUE}'`,
      "ENV DSN host=db password=***",
    ],
    [
      `ENV DSN="host=db password=" TITLE="" API_TOKEN=${FAKE_VALUE}`,
      'ENV DSN="host=db password=" TITLE="" API_TOKEN=***',
    ],
    [`ENV API_TOKEN\uFEFFab ${FAKE_VALUE}`, "ENV API_TOKEN\uFEFF***"],
    [`ENV API_TOKEN\uFEFFa=b ${FAKE_VALUE}`, "ENV API_TOKEN\uFEFF***"],
    [`ENV API_TOKEN\uFEFF${FAKE_VALUE}`, "ENV API_TOKEN\uFEFF***"],
    [
      String.raw`ENV DSN host=db password=ab\ ${FAKE_VALUE}`,
      "ENV DSN host=db password=***",
    ],
    [
      String.raw`ENV DSN "host=db password=\"ab ${FAKE_VALUE}\""`,
      'ENV DSN "host=db password=***"',
    ],
    [
      `ENV DSN="host=db password=${FAKE_VALUE} user=app" MODE=prod`,
      'ENV DSN="host=db password=*** user=app" MODE=prod',
    ],
  ])("%s", (line, frame) => {
    expect(reportsSecret(`FROM alpine:3.21\n${line}`)).toBe(true);
    expect(redactSecretLines([line])).toEqual([frame]);
  });
});

// `no-secrets-in-env` reads no pair at the start of a value or behind a `;` or a
// comma.
describe("a password that the rule does not report", () => {
  test.each([
    [`ENV DSN='password="ab"${FAKE_VALUE}'`, "ENV DSN='password=***'"],
    [
      `ENV DSN='password="ab"" ${FAKE_VALUE}"' MODE=prod`,
      "ENV DSN='password=***' MODE=prod",
    ],
    [
      String.raw`ENV DSN="password=ab\"${FAKE_VALUE} host=db"`,
      'ENV DSN="password=***"',
    ],
    [
      `ENV DSN="password=${FAKE_VALUE} host=db" MODE=prod`,
      'ENV DSN="password=*** host=db" MODE=prod',
    ],
    [`ENV DSN='password=""${FAKE_VALUE}'`, "ENV DSN='password=***'"],
    [`ENV DSN="password=''ab ${FAKE_VALUE}''"`, 'ENV DSN="password=***"'],
    [
      `ENV DSN=password="ab ${FAKE_VALUE}" MODE=prod`,
      "ENV DSN=password=*** MODE=prod",
    ],
    [
      String.raw`ENV DSN=password=ab\ ${FAKE_VALUE} MODE=prod`,
      "ENV DSN=password=*** MODE=prod",
    ],
    [`ARG OPTS=-Ddb.password=${FAKE_VALUE}`, "ARG OPTS=-Ddb.password=***"],
    [
      `ENV DSN="host=db;password=${FAKE_VALUE}"`,
      'ENV DSN="host=db;password=***"',
    ],
    [
      `ENV HEADERS="x-tenant=ab,api-key=${FAKE_VALUE},x-id=1" MODE=prod`,
      'ENV HEADERS="x-tenant=ab,api-key=***" MODE=prod',
    ],
    [
      `ENV DSN="host=db;password=&${FAKE_VALUE}" MODE=prod`,
      'ENV DSN="host=db;password=***" MODE=prod',
    ],
    [`ENV DSN=password=|${FAKE_VALUE}`, "ENV DSN=password=***"],
    [
      `ENV DSN="host=db;password=;${FAKE_VALUE}"`,
      'ENV DSN="host=db;password=***"',
    ],
    [
      `ENV DSN='password="$DB_PASSWORD"${FAKE_VALUE};user=app'`,
      "ENV DSN='password=***'",
    ],
    [
      `ENV DSN="host=db;password=\${DB_PASSWORD:-${FAKE_VALUE}};user=app"`,
      'ENV DSN="host=db;password=***"',
    ],
    [
      `ENV DSN="host=db;password"=${FAKE_VALUE} MODE=prod`,
      'ENV DSN="host=db;password"=*** MODE=prod',
    ],
    [
      `ENV DSN="host=db pass"word=${FAKE_VALUE} MODE=prod`,
      'ENV DSN="host=db pass"word=*** MODE=prod',
    ],
    [`ENV "DB_PASSWORD"=${FAKE_VALUE}`, 'ENV "DB_PASSWORD"=***'],
    [`ENV DB_'PASSWORD' "ab ${FAKE_VALUE}" MODE=prod`, "ENV DB_'PASSWORD' ***"],
    [
      `ENV DSN='password="$PREFIX""${FAKE_VALUE}";user=app'`,
      "ENV DSN='password=***'",
    ],
    [
      `ENV DSN='host=db;password="$PREFIX-"${FAKE_VALUE}'`,
      "ENV DSN='host=db;password=***'",
    ],
    [
      `ENV DSN="host=db;password=;${FAKE_VALUE} user=app"`,
      'ENV DSN="host=db;password=*** user=app"',
    ],
    [
      "ENV DSN=password=;onlyletters MODE=prod",
      "ENV DSN=password=*** MODE=prod",
    ],
    [
      `ENV DSN='host=db;password=&" ${FAKE_VALUE}"'`,
      "ENV DSN='host=db;password=***'",
    ],
  ])("%s is hidden", (line, frame) => {
    expect(redactSecretLines([line])).toEqual([frame]);
  });

  test("a very long default is hidden", () => {
    const value = FAKE_VALUE.repeat(100);

    expect(
      redactSecretLines([`ENV DSN="password=\${X:-${value}};user=app"`])
    ).toEqual(['ENV DSN="password=***"']);
  });

  test.each([
    `ENV DSN='password="" user=app'`,
    "ENV DSN='host=db;password=;user=app'",
    'ENV DSN="host=db password="',
    `ENV DSN="host=db password=" TITLE="a b"`,
    "ENV DSN=password=$DB_PASSWORD",
    `ENV DSN='password="$DB_PASSWORD" user=app'`,
    `ENV DSN='password="";user=app'`,
    `ENV DSN='host=db;password="$DB_PASSWORD";user=app'`,
    String.raw`ENV DSN="host=db;password=\"$DB_PASSWORD\";user=app"`,
    `ENV DSN='host=db;password='"$DB_PASSWORD"';user=app'`,
    `ENV DSN="host=db;password="$DB_PASSWORD`,
    `ENV DSN='password="$DB_PASSWORD",'`,
    'ENV H="tenant=ab,token=,region=eu"',
    "ENV H=token=,region=eu",
    'ENV H="tenant=ab,token=,"',
    "ENV OPTS=--password-file=/run/secrets/db",
    `ENV CONFIG='{"dsn":"host=db;password=$DB_PASSWORD", "user":"app"}'`,
    `ENV ARGS='["--password=$DB_PASSWORD","--user=app"]'`,
    `ENV START='sh -c "app --password=$DB_PASSWORD" && echo done'`,
    `ENV QUERY="psql 'host=db password=$DB_PASSWORD' -c 'select 1'"`,
    'ENV DSN="host=db;password=$DB_PASSWORD"-app',
    'ENV API_TOKEN="$FIRST"-"$SECOND"',
  ])("%s holds none", (line) => {
    expect(redactSecretLines([line])).toEqual([line]);
  });
});

// BuildKit drops the quotes and the escape characters of a key.
test("a secret key is known wherever a quote or an escape stands in it", () => {
  const key = "DB_PASSWORD";

  const lines = Array.from({ length: key.length }, (_item, at) => {
    const [first, rest] = [key.slice(0, at), key.slice(at)];

    return [`${first}"${rest}"`, `${first}'${rest}'`, `${first}\\${rest}`];
  })
    .flat()
    .flatMap((written) => [
      `ARG ${written}=${FAKE_VALUE}`,
      `ENV ${written}=${FAKE_VALUE}`,
      `ENV ${written} ${FAKE_VALUE}`,
      `ONBUILD ENV ${written} ${FAKE_VALUE}`,
    ]);

  expect(
    lines.filter((line) => redactSecretLines([line])[0].includes(FAKE_VALUE))
  ).toEqual([]);
});

const QUOTINGS = ["", '"', "'", '""', "''", '\\"', "\\'", "\\ ", "ab"];

// No blank ends the password, so all of it stands behind the key.
test("a password is hidden however it is quoted", () => {
  const lines = QUOTINGS.flatMap((first) =>
    QUOTINGS.flatMap((second) =>
      QUOTINGS.map((third) => `password=${first}${second}${third}${FAKE_VALUE}`)
    )
  ).flatMap((pair) => [
    `ENV DSN=${pair} MODE=prod`,
    `ENV DSN='${pair}'`,
    `ENV DSN="host=db ${pair}"`,
    `ENV DSN='host=db;${pair}' MODE=prod`,
    `ENV DSN host=db ${pair}`,
    `ONBUILD ARG DSN="${pair} host=db"`,
  ]);

  expect(
    lines.filter((line) => redactSecretLines([line])[0].includes(FAKE_VALUE))
  ).toEqual([]);
});

// To BuildKit, a carriage return in the middle of a line is a blank in the value.
describe("an ENV value that holds a carriage return", () => {
  test.each([
    [`ENV API_TOKEN true\r${FAKE_VALUE}`, "ENV API_TOKEN ***"],
    [`ENV API_TOKEN ab\r\r${FAKE_VALUE} c`, "ENV API_TOKEN ***"],
    [`ENV API_TOKEN "ab\r${FAKE_VALUE}"`, "ENV API_TOKEN ***"],
    [
      `ENV API_TOKEN=ab\rDB_PASSWORD=${FAKE_VALUE}`,
      "ENV API_TOKEN=***\rDB_PASSWORD=***",
    ],
    [
      `ENV H="Authorization: Bearer ab\r${FAKE_VALUE}" DB_PASSWORD=${FAKE_VALUE}`,
      'ENV H="Authorization: ***" DB_PASSWORD=***',
    ],
  ])("%j is hidden", (line, frame) => {
    expect(reportsSecret(`FROM alpine:3.21\n${line}`)).toBe(true);
    expect(redactSecretLines([line])).toEqual([frame]);
  });
});

describe("a pair behind a blank that BuildKit knows", () => {
  test.each(["ENV", "ARG", "ONBUILD ENV"])("%s hides the value", (keyword) => {
    const lines = GO_SPACES.map(
      ({ blank }) =>
        `${keyword} ${blank}MODE=prod${blank}API_TOKEN=${FAKE_VALUE}`
    );

    expect(
      lines.filter((line) => !reportsSecret(`FROM alpine:3.21\n${line}`))
    ).toEqual([]);

    expect(lines.map((line) => redactSecretLines([line])[0])).toEqual(
      lines.map((line) => line.replace(FAKE_VALUE, "***"))
    );
  });
});
