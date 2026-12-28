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

const environment = (...lines: string[]): FuzzInput =>
  compose("services:", " a:", "  environment:", ...lines);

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
  [
    "the code frame printed a list entry that ends in a colon",
    environment(`   - DSN=Pwd=${SECRET};:`),
  ],
  [
    "the code frame printed what stands behind a colon in a list entry",
    environment(`   - API_TOKEN=two: ${SECRET}`),
  ],
  [
    "the code frame printed an entry written as a key without a value",
    environment(`   DSN=Pwd=${SECRET};`),
  ],
  [
    "the code frame printed the items below a secret key",
    environment("   A_TOKEN:", `    - ${SECRET}`),
  ],
  [
    "the code frame printed a password that ends in a colon in a command",
    compose(
      "services:",
      " a:",
      "  command:",
      "   - --password",
      `   - ${SECRET}:`
    ),
  ],
  [
    "the code frame printed the second word of a password",
    environment(`   - DSN=Pwd=two ${SECRET};Server=db`),
  ],
  [
    "the code frame printed a value again in a comment",
    environment(`   - A_TOKEN=${SECRET} # not ${SECRET}`),
  ],
  [
    "the message printed a password in a key",
    environment(
      `   U=postgres://app:two ${SECRET}@db/a: postgres://a:${SECRET}@db/a`
    ),
  ],
  [
    "the code frame printed a word that Docker refuses behind a secret",
    dockerfile("FROM a", `ENV A_TOKEN=two ${SECRET}`),
  ],
  [
    "the code frame printed a connection string in a RUN",
    dockerfile("FROM a", `RUN DSN='Server=db;Pwd=two ${SECRET};' make`),
  ],
  [
    "the code frame printed the lines below a secret key in a heredoc",
    dockerfile("COPY <<EOF /a", "password:", `  - ${SECRET}`, "EOF"),
  ],
  [
    "the code frame printed an ENV without an equals sign in a comment",
    dockerfile("FROM a", `# ENV A_TOKEN ${SECRET}`),
  ],
  [
    "the code frame printed an ENV that a backslash joins to a RUN",
    dockerfile("RUN \\", `ENV API_TOKEN \${A:-\${B:-${SECRET}}}b`),
  ],
  [
    "the code frame printed a bare value in a comment",
    dockerfile("ENV\\", `#${SECRET}${SECRET}`),
  ],
  [
    "the code frame printed a password for a misspelled chpasswd",
    dockerfile("FROM a", `RUN echo "root:${SECRET}" | chpasswdd`),
  ],
  [
    "the code frame printed a password for the path of chpasswd",
    dockerfile("FROM a", `RUN echo "root:${SECRET}" | /usr/sbin/chpasswd`),
  ],
  [
    "a warning printed a setting in an ignore comment",
    compose(`# docker-doctor-ignore-file {API_TOKEN: two ${SECRET}`),
  ],
  [
    "the code frame printed a setting in the reason of an ignore",
    dockerfile(
      `# docker-doctor-ignore no-root-user -- API_TOKEN: two ${SECRET}`,
      "FROM a"
    ),
  ],
  [
    "the message printed a value that looks like the scheme of a URL",
    dockerfile("FROM a", `ADD DB_PASSWORD=${SECRET}:// /b`),
  ],
  [
    "the message printed a setting that is the name of a service",
    compose("services:", " ? >", `  {API_TOKEN: ${SECRET}`, " : image: a"),
  ],
  [
    "two hidden texts that read the same in a finding",
    compose(
      "services:",
      " a:",
      `  models: ["DB_PASSWORD=two ${SECRET}", "DB_PASSWORD=${SECRET}"]`
    ),
  ],
];

/**
 * Each input put a secret in a message, a reason or a warning once. The code frame still
 * shows some of them.
 */
export const MESSAGE_COUNTEREXAMPLES: [fault: string, input: FuzzInput][] = [
  [
    "the default of a variable in a FROM",
    dockerfile(`FROM \${DB_PASSWORD:-${SECRET}}`),
  ],
  [
    "what the default of a variable in a FROM resolves to",
    dockerfile(`ARG DB_PASSWORD=${SECRET}`, "FROM $DB_PASSWORD"),
  ],
  [
    "the second word of a platform in a FROM",
    dockerfile(`FROM --platform=DB_PASSWORD=two ${SECRET}`),
  ],
  [
    "a setting with a colon in an ADD",
    dockerfile("FROM a", `ADD API_TOKEN:${SECRET} /x`),
  ],
  [
    "a setting in the place where an ADD writes",
    dockerfile("FROM a", `ADD x /DB_PASSWORD=two ${SECRET}`),
  ],
  [
    "a sentence in a reason",
    dockerfile(
      "FROM a",
      `# docker-doctor-ignore pin-image-version -- the token is ${SECRET}`,
      "FROM a"
    ),
  ],
  [
    "a name and a value in a reason",
    dockerfile(
      "FROM a",
      `# docker-doctor-ignore pin-image-version -- needs DB_PASSWORD ${SECRET}`,
      "FROM a"
    ),
  ],
  [
    "a name and a value in an unknown rule",
    dockerfile(`# docker-doctor-ignore DB_PASSWORD ${SECRET}`, "FROM a"),
  ],
  [
    "a short scheme behind a secret name in a service",
    compose("services:", ` "PRIVATE_KEY=a://${SECRET}": {image: a}`),
  ],
  [
    "the end of a value with the signs of a URL",
    compose("services:", ` "DB_PASSWORD=${SECRET}://": {image: a}`),
  ],
  [
    "the target of a volume that is cut in a password",
    compose(
      "services:",
      " a:",
      "  volumes:",
      `   - /DB_PASSWORD=two:${SECRET}`
    ),
  ],
  [
    "the target of a volume that is cut behind a secret name",
    compose(
      "services:",
      " a:",
      "  volumes:",
      `   - /etc:/API_TOKEN=://${SECRET}`,
      `   - /API_TOKEN=://${SECRET}:/x`
    ),
  ],
  [
    "a password for docker login in a RUN",
    dockerfile(
      "FROM a",
      "COPY . .",
      `RUN echo ${SECRET} | docker login -u me --password-stdin && npm install`
    ),
  ],
];
