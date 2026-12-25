import type { FuzzInput } from "./scan";

const SECRET = "Hunter2Zq9Xw";

const dockerfile = (...lines: string[]): FuzzInput => ({
  canaries: [SECRET],
  content: lines.join("\n"),
  kind: "dockerfile",
});

const compose = (...lines: string[]): FuzzInput => ({
  ...dockerfile(...lines),
  kind: "compose",
});

/**
 * Each input broke an invariant of the scan once, shrunk to the least that
 * showed it.
 */
export const COUNTEREXAMPLES: [fault: string, input: FuzzInput][] = [
  [
    "a finding pointed at the blank line above a file without a FROM",
    dockerfile("", "RUN"),
  ],
  [
    "a comment above a file without a FROM moved its findings to the comment",
    dockerfile("RUN"),
  ],
  [
    "an ignore above a file without a FROM silenced another rule",
    dockerfile("USER"),
  ],
  [
    "a service without a name had findings without a line",
    compose("services:", " :", "  privileged: true"),
  ],
  [
    "!!omap on a service crashed the scan",
    compose("services:", " a: !!omap [x]"),
  ],
  [
    "a mount written twice was reported twice",
    compose(
      "services:",
      " a:",
      "  volumes: ['/docker.sock:/a', '/docker.sock:/a']"
    ),
  ],
  [
    "a secret written twice in one ARG was reported twice",
    dockerfile(`ARG A_TOKEN=${SECRET} A_TOKEN=${SECRET}`),
  ],
  [
    "a byte order mark hid the key without a name on the next line",
    compose(" i:", ":"),
  ],
  [
    "CRLF line ends made a comment inside a value an error",
    compose(":", "", "#", " a", "a"),
  ],
  [
    "a tab at the end of the file was refused, and a newline behind it not",
    compose("services:", "\t"),
  ],
  [
    "the error for an escape directive printed its value",
    dockerfile(`#escape=TOKEN=\${A:-${SECRET}}`),
  ],
  [
    "the error for an alias printed its name",
    compose(`   TOKEN: *${SECRET}`, ""),
  ],
  [
    "the code frame printed the value behind a quoted key",
    compose("services:", "  a:", `      "TOKEN": ${SECRET}`),
  ],
  [
    "the code frame printed the end of a value with an escaped space",
    dockerfile(`LABEL TOKEN=a\\ ${SECRET}`),
  ],
  [
    "the code frame printed a default inside the default of a variable",
    dockerfile(`ENV API_TOKEN \${A:-\${B:-${SECRET}}} b`),
  ],
  [
    "the code frame printed a connection string in a list",
    compose(
      "services:",
      " a:",
      "  environment:",
      `   - DSN=Pwd=${SECRET};Server=db`
    ),
  ],
  [
    "the code frame printed a secret behind a $$ in an inline Dockerfile",
    compose(
      "services:",
      " a:",
      "  build:",
      "   dockerfile_inline: |",
      "    FROM a",
      `    ARG PG=${SECRET}`,
      "    ENV PGPASSWORD=$$PG"
    ),
  ],
  [
    "the code frame printed a secret of the service __proto__",
    compose("services:", " __proto__:", `  environment: {A_TOKEN: ${SECRET}}`),
  ],
];
