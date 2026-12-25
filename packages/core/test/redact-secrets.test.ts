import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { socketProxyRisk } from "../src/rules/compose-socket-proxy";
import { allRules } from "../src/rules/index";
import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { findUrlPasswords, isSecretKey } from "../src/rules/secret-keywords";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { cpuMilliseconds, leastCpuMilliseconds } from "./cpu-time";

const PLACEHOLDER = "PLACEHOLDER_TOKEN_VALUE";

describe("redactSecrets", () => {
  const masked = [
    {
      input: `ADD https://ci:${PLACEHOLDER}@example.com/a.bin /a`,
      output: "ADD https://***@example.com/a.bin /a",
    },
    {
      input: `curl -https://ci:${PLACEHOLDER}@example.com/a 1.https://ci:${PLACEHOLDER}@example.com/b`,
      output: "curl -https://***@example.com/a 1.https://***@example.com/b",
    },
    {
      input: "      DATABASE_URL: postgres://app:FAKEpw@db:5432/app",
      output: "      DATABASE_URL: postgres://***@db:5432/app",
    },
    {
      input: "ENV REDIS_URL redis://:FAKEpw@redis",
      output: "ENV REDIS_URL redis://***@redis",
    },
    {
      input: `git clone https://${PLACEHOLDER}@github.com/o/r.git`,
      output: "git clone https://***@github.com/o/r.git",
    },
    {
      input: "git clone ssh://git@github.com/o/r.git",
      output: "git clone ssh://***@github.com/o/r.git",
    },
    {
      input: `NPM_TOKEN=${PLACEHOLDER} npm ci`,
      output: "NPM_TOKEN=*** npm ci",
    },
    {
      input: "      DATABASE_URL: postgres://a:FAKE@pw@host:5432/app",
      output: "      DATABASE_URL: postgres://***@host:5432/app",
    },
    {
      input: "ENV REDIS_URL redis://:FAKE@pw@@redis/0 # cache",
      output: "ENV REDIS_URL redis://***@redis/0 # cache",
    },
    {
      input:
        "WEBHOOK_URL=https://hooks.example.com:8443?notify=ops@example.com",
      output: "WEBHOOK_URL=https://hooks.example.com:8443?***",
    },
    {
      input: "ENV MAX_SECRET_KEY=FAKEtoken123",
      output: "ENV MAX_SECRET_KEY=***",
    },
    {
      input: "MIN_IO_ROOT_PASSWORD: FAKEtoken123",
      output: "MIN_IO_ROOT_PASSWORD: ***",
    },
    {
      input: "MAX_BOT_TOKEN=FAKEtoken123 MAX_API_KEY=FAKEtoken123",
      output: "MAX_BOT_TOKEN=*** MAX_API_KEY=***",
    },
    {
      input: "MAX_TOKEN=4096 MIN_TOKENS=16",
      output: "MAX_TOKEN=4096 MIN_TOKENS=16",
    },
    {
      input: `export DB_PASSWORD="${PLACEHOLDER} with spaces" && run`,
      output: "export DB_PASSWORD=*** && run",
    },
    {
      input: `npm config set //registry.npmjs.org/:_authToken=${PLACEHOLDER}`,
      output: "npm config set //registry.npmjs.org/:_authToken=***",
    },
    {
      input: `tool --api-key=${PLACEHOLDER} --apiKey ${PLACEHOLDER}`,
      output: "tool --api-key=*** --apiKey ***",
    },
    {
      input: `ADD https://example.com/a.tgz?token=${PLACEHOLDER} /opt/`,
      output: "ADD https://example.com/a.tgz?*** /opt/",
    },
    {
      input: `curl -https://example.com/p?token=${PLACEHOLDER} 1.https://example.com/q?sig=${PLACEHOLDER}`,
      output: "curl -https://example.com/p?*** 1.https://example.com/q?***",
    },
    {
      input: `ADD https://example.com/pkg(v1).tar.gz?token=${PLACEHOLDER} /tmp/`,
      output: "ADD https://example.com/pkg(v1).tar.gz?*** /tmp/",
    },
    {
      input: `RUN V=$(curl -fsSL https://example.com/y?t=${PLACEHOLDER}) && echo ok`,
      output: "RUN V=$(curl -fsSL https://example.com/y?*** && echo ok",
    },
    {
      input: `curl 'https://b.s3.amazonaws.com/k?X-Amz-Date=1&X-Amz-Signature=${PLACEHOLDER}' -o k`,
      output: "curl 'https://b.s3.amazonaws.com/k?***' -o k",
    },
    {
      input: `curl https://example.com/p?sig=${PLACEHOLDER}&&npm install`,
      output: "curl https://example.com/p?***&&npm install",
    },
    {
      input: `ADD https://ci:${PLACEHOLDER}@example.com/a.bin?v=1#frag /a`,
      output: "ADD https://***@example.com/a.bin?***#frag /a",
    },
    {
      input: `curl -H "Authorization: Bearer ${PLACEHOLDER}" https://example.com`,
      output: 'curl -H "Authorization: ***" https://example.com',
    },
    {
      input: `curl --header 'authorization: Basic ${PLACEHOLDER}' https://example.com`,
      output: "curl --header 'authorization: ***' https://example.com",
    },
    {
      input: `curl -H "Proxy-Authorization:Basic ${PLACEHOLDER}" https://example.com`,
      output: 'curl -H "Proxy-Authorization:***" https://example.com',
    },
    {
      input: `curl -H 'PRIVATE-TOKEN: ${PLACEHOLDER}' https://example.com`,
      output: "curl -H 'PRIVATE-TOKEN: ***' https://example.com",
    },
    {
      input: `wget --header="X-API-Key: ${PLACEHOLDER}" https://example.com`,
      output: 'wget --header="X-API-Key: ***" https://example.com',
    },
    {
      input: `Running 'curl --header 'X-Auth-Token: ${PLACEHOLDER}' https://example.com && npm install' after copying`,
      output:
        "Running 'curl --header 'X-Auth-Token: ***' https://example.com && npm install' after copying",
    },
    {
      input: `curl -H "Cookie: session=${PLACEHOLDER}" https://example.com`,
      output: 'curl -H "Cookie: ***" https://example.com',
    },
    {
      input: `curl -H 'cookie:session=${PLACEHOLDER}; theme=dark' https://example.com`,
      output: "curl -H 'cookie:***' https://example.com",
    },
    {
      input: `curl -H "Cookie: session=abc; theme=$THEME" https://example.com`,
      output: 'curl -H "Cookie: ***" https://example.com',
    },
    {
      input: `curl -H "Cookie: $SESSION; theme=dark" https://example.com`,
      output: 'curl -H "Cookie: ***" https://example.com',
    },
    {
      input: `curl -H 'Set-Cookie: id=${PLACEHOLDER}' https://example.com`,
      output: "curl -H 'Set-Cookie: ***' https://example.com",
    },
    {
      input: `curl -u deploy:${PLACEHOLDER} https://example.com`,
      output: "curl -u *** https://example.com",
    },
    {
      input: `curl -uadmin:${PLACEHOLDER} https://example.com`,
      output: "curl -u*** https://example.com",
    },
    {
      input: `curl -u"admin:${PLACEHOLDER}" https://example.com`,
      output: "curl -u*** https://example.com",
    },
    {
      input: `RUN sh -c 'curl -uadmin:${PLACEHOLDER}'`,
      output: "RUN sh -c 'curl -u***'",
    },
    {
      input: `RUN sh -c "curl -uadmin:${PLACEHOLDER}"`,
      output: 'RUN sh -c "curl -u***"',
    },
    {
      input: `RUN x=$(curl -uadmin:${PLACEHOLDER} https://example.com)`,
      output: "RUN x=$(curl -u*** https://example.com)",
    },
    {
      input: `RUN x=$(curl -uadmin:${PLACEHOLDER})`,
      output: "RUN x=$(curl -u***)",
    },
    {
      input: "curl -u $USER:$PASS https://example.com",
      output: "curl -u *** https://example.com",
    },
    {
      input: `curl --user "deploy:${PLACEHOLDER}" https://example.com`,
      output: "curl --user *** https://example.com",
    },
    {
      input: `curl --proxy-user proxy:${PLACEHOLDER} https://example.com`,
      output: "curl --proxy-user *** https://example.com",
    },
    {
      input: `tool --user=deploy:${PLACEHOLDER}`,
      output: "tool --user=***",
    },
    {
      input: `curl -H "X-API-Key: ${PLACEHOLDER}  " https://example.com`,
      output: 'curl -H "X-API-Key: ***" https://example.com',
    },
    {
      input: `      POSTGRES_PASSWORD: ${PLACEHOLDER}`,
      output: "      POSTGRES_PASSWORD: ***",
    },
    {
      input: `      - API_TOKEN: "${PLACEHOLDER} with spaces" # keep`,
      output: "      - API_TOKEN: ***",
    },
    {
      input: `    db_password: '${PLACEHOLDER}'`,
      output: "    db_password: ***",
    },
    {
      input: "      POSTGRES_PASSWORD: correct horse battery staple",
      output: "      POSTGRES_PASSWORD: ***",
    },
    {
      input: `# POSTGRES_PASSWORD: ${PLACEHOLDER}`,
      output: "# POSTGRES_PASSWORD: ***",
    },
    {
      input: `Authorization: Bearer ${PLACEHOLDER}`,
      output: "Authorization: ***",
    },
    {
      input: [
        "    environment:",
        "      POSTGRES_USER: app",
        `      POSTGRES_PASSWORD: ${PLACEHOLDER}\r`,
        "      NODE_ENV: production",
      ].join("\n"),
      output: [
        "    environment:",
        "      POSTGRES_USER: app",
        "      POSTGRES_PASSWORD: ***\r",
        "      NODE_ENV: production",
      ].join("\n"),
    },
    {
      input: `ENV DB_PASSWORD ${PLACEHOLDER}`,
      output: "ENV DB_PASSWORD ***",
    },
    {
      input: `  env api_token "${PLACEHOLDER} with spaces" \\`,
      output: "  env api_token ***",
    },
    {
      input: [
        "FROM node:22",
        `ENV GITHUB_PAT ${PLACEHOLDER}\r`,
        "ENV NODE_ENV production",
      ].join("\n"),
      output: [
        "FROM node:22",
        "ENV GITHUB_PAT ***\r",
        "ENV NODE_ENV production",
      ].join("\n"),
    },
  ];

  test.each(masked)("masks $output", ({ input, output }) => {
    expect(redactSecrets(input)).toBe(output);
  });

  test.each(masked)("masking $output twice changes nothing", ({ output }) => {
    expect(redactSecrets(output)).toBe(output);
  });

  const unchanged = [
    "ADD https://example.com/tool.tar.gz /tool",
    "git@github.com:org/repo.git",
    "NODE_ENV=production npm ci --omit=dev",
    "NPM_TOKEN=$NPM_TOKEN npm ci",
    "AUTH_ENABLED=true PATH=/usr/local/bin:$PATH",
    "POSTGRES_PASSWORD_FILE=/run/secrets/db",
    "Potential secret found in ENV: 'API_TOKEN'.",
    "docker login --password-stdin",
    "curl https://example.com/health && npm install",
    "https://docs.example.com:443#contact:me@example.com",
    "a mail to me@example.com about https://example.com:443",
    "ADD https://example.com/pkg(v1).tar.gz /tmp/",
    "docker run -u 1000:1000 app",
    "docker run --user 0:0 app",
    "su -u app",
    "docker run -u1000:1000 app",
    "mysql -uroot -h db",
    "tar -uf archive.tar app",
    "curl --unsafe:x https://example.com",
    "curl --usera:b https://example.com",
    'curl -H "Content-Type: application/json" https://example.com',
    'curl -H "Authorization: Bearer $TOKEN" https://example.com',
    'curl -H "Cookie: $SESSION" https://example.com',
    `curl -H "Cookie: \${SESSION}" https://example.com`,
    'curl -H "Accept: text/html" https://example.com',
    "curl -H 'PRIVATE-TOKEN: $CI_TOKEN' https://example.com",
    'curl -H "X-Auth-Enabled: true" https://example.com',
    "Base image 'auth:1.2' may be a full-OS distribution.",
    "      POSTGRES_PASSWORD: $DB_PASSWORD",
    `      POSTGRES_PASSWORD: \${DB_PASSWORD}`,
    `      POSTGRES_PASSWORD: \${DB_PASSWORD} # from the .env file`,
    "      POSTGRES_PASSWORD_FILE: /run/secrets/db_password",
    "      AUTH_ENABLED: true",
    '      MYSQL_ALLOW_EMPTY_PASSWORD: "yes"',
    "      POSTGRES_PASSWORD:",
    "      NODE_ENV: production",
    "    image: auth:1.2",
    "      cookie: enabled",
    "  Cookie: enabled",
    "  set-cookie: on",
    "# Set the password: see the README",
    "Service db has password: weak",
    "ENV NODE_ENV production",
    "ENV DB_PASSWORD $DB_PASSWORD",
    "ENV DB_PASSWORD_FILE /run/secrets/db_password",
    "ENV AUTH_ENABLED true",
    "ENV DB_PASSWORD",
    "ENV DB_PASSWORD=$DB_PASSWORD",
    "Set ENV DB_PASSWORD at run time",
    "ARG DB_PASSWORD",
  ];

  test.each(unchanged)("leaves %p alone", (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  const providerTokens = [
    { name: "OpenAI", token: `sk-${"a1".repeat(20)}` },
    { name: "Hugging Face", token: `hf_${"a1".repeat(17)}` },
    { name: "GitHub", token: `ghp_${"a1".repeat(18)}` },
    { name: "GitHub fine-grained", token: `github_pat_${"a1".repeat(20)}` },
    { name: "AWS access key id", token: `AKIA${"A1".repeat(8)}` },
    { name: "Stripe", token: `sk_live_${"a1".repeat(12)}` },
    { name: "GitLab", token: `glpat-${"a1".repeat(10)}` },
    { name: "Slack bot", token: `xoxb-1234567890-${"a1".repeat(12)}` },
    { name: "Google", token: `AIza${"a1".repeat(17)}b` },
  ];

  test.each(providerTokens)(
    "masks a $name token under any key",
    ({ token }) => {
      expect(redactSecrets(`ENV FOO=${token}`)).toBe("ENV FOO=***");
      expect(redactSecrets(`      FOO: ${token}`)).toBe("      FOO: ***");
      expect(redactSecrets(`run --flag ${token} next`)).toBe(
        "run --flag *** next"
      );
      expect(redactSecrets(`"${token}"`)).toBe('"***"');
    }
  );

  test("leaves a short or embedded token prefix alone", () => {
    const text = `ENV FOO=sk-short task-${"a1".repeat(20)} hf_${"a1".repeat(5)}`;

    expect(redactSecrets(text)).toBe(text);
  });

  test("every rule's own message and help text is unchanged", () => {
    for (const rule of allRules) {
      expect(redactSecrets(rule.message)).toBe(rule.message);
      expect(redactSecrets(rule.help)).toBe(rule.help);
    }
  });
});

describe("redactSecretLines", () => {
  test.each([">-", "|", "|2-", ">+ # folded"])(
    "masks the block scalar %s under a secret key and not the key after it",
    (indicator) => {
      const lines = [
        "    environment:",
        `      API_TOKEN: ${indicator}`,
        "        FAKEtokenvalue123456",
        "",
        "        FAKEsecondline",
        "      LOG_LEVEL: debug",
      ];

      expect(redactSecretLines(lines)).toEqual([
        "    environment:",
        "      API_TOKEN: ***",
        "        ***",
        "",
        "        ***",
        "      LOG_LEVEL: debug",
      ]);
    }
  );

  test("masks a block scalar under a list item", () => {
    expect(
      redactSecretLines(["  - DB_PASSWORD: |", "      FAKEpw", "  - next"])
    ).toEqual(["  - DB_PASSWORD: ***", "      ***", "  - next"]);
  });

  test("leaves a block scalar under a key that is not secret", () => {
    const lines = [
      "    command: >-",
      "      sh -c 'echo ready'",
      "    image: alpine:3.20",
    ];

    expect(redactSecretLines(lines)).toEqual(lines);
  });

  test("masks the value of a secret flag on the next line of a Dockerfile", () => {
    expect(
      redactSecretLines([
        "RUN login --password \\",
        "    FAKEpass123 && true",
        "RUN echo done",
      ])
    ).toEqual(["RUN login --password \\", "    *** && true", "RUN echo done"]);
  });

  test("leaves the next line after a flag that is not secret", () => {
    const lines = ["RUN apt-get install --yes \\", "    curl"];

    expect(redactSecretLines(lines)).toEqual(lines);
  });

  test("leaves a variable on the next line after a secret flag", () => {
    const lines = ["RUN login --password \\", '    "$PASSWORD"'];

    expect(redactSecretLines(lines)).toEqual(lines);
  });

  test("masks a config set value on a line joined to its key", () => {
    expect(
      redactSecretLines([
        "RUN npm config set \\",
        "    _authToken FAKEtokenvalue123456 && npm install",
        "RUN echo done",
      ])
    ).toEqual([
      "RUN npm config set \\",
      "    _authToken *** && npm install",
      "RUN echo done",
    ]);
  });

  test("masks a config set value on the line after its key", () => {
    expect(
      redactSecretLines([
        "RUN npm config set _authToken \\",
        "    FAKEtokenvalue123456",
      ])
    ).toEqual(["RUN npm config set _authToken \\", "    ***"]);
  });

  test("masks each line as redactSecrets does", () => {
    const line = `ENV NPM_TOKEN=${PLACEHOLDER}`;

    expect(redactSecretLines([line])).toEqual([redactSecrets(line)]);
  });
});

describe("no Dockerfile rule repeats a credential", () => {
  const dockerfile = [
    "FROM node:22",
    `ARG GITHUB_PAT=${PLACEHOLDER}`,
    `ENV API_TOKEN=${PLACEHOLDER}`,
    `ADD https://ci:${PLACEHOLDER}@example.com/tool.bin /tool.bin`,
    `ADD https://${PLACEHOLDER}@example.com/vendor.tar.gz /vendor`,
    `ADD ftp://ci:${PLACEHOLDER}@example.com/notes.txt /notes.txt`,
    `ADD https://example.com/a.tgz?token=${PLACEHOLDER} /opt/`,
    "COPY . .",
    `RUN NPM_TOKEN=${PLACEHOLDER} npm ci`,
    `RUN npm config set //registry.npmjs.org/:_authToken=${PLACEHOLDER} && npm install`,
    `RUN pip install --index-url https://__token__:${PLACEHOLDER}@pypi.example.com/simple flask`,
    `RUN yarn install --auth-token ${PLACEHOLDER}`,
    `RUN curl -H "Authorization: Bearer ${PLACEHOLDER}" https://example.com/ping && npm install`,
    `RUN curl --header 'PRIVATE-TOKEN: ${PLACEHOLDER}' https://example.com/ping && npm install`,
    `RUN curl -u deploy:${PLACEHOLDER} https://example.com/pkg && npm install`,
  ].join("\n");

  const diagnostics = runDockerfileRules(
    parseDockerfile(dockerfile, "Dockerfile"),
    "Dockerfile",
    ["Dockerfile"]
  );

  test("the fixture reaches every rule that quotes Dockerfile text", () => {
    const rules = new Set(diagnostics.map((d) => d.rule));

    for (const rule of [
      "docker-doctor/no-secrets-in-env",
      "docker-doctor/no-add-remote",
      "docker-doctor/prefer-copy-over-add",
      "docker-doctor/order-layers",
      "docker-doctor/avoid-dev-dependencies",
    ]) {
      expect(rules).toContain(rule);
    }
  });

  test("no message or help contains the credential", () => {
    for (const diagnostic of diagnostics) {
      expect(diagnostic.message).not.toContain(PLACEHOLDER);
      expect(diagnostic.help).not.toContain(PLACEHOLDER);
    }
  });

  test("the secrets rules still name the keys", () => {
    const keys = diagnostics
      .filter((d) => d.rule === "docker-doctor/no-secrets-in-env")
      .map((d) => d.message);

    expect(keys.some((m) => m.includes("'GITHUB_PAT'"))).toBe(true);
    expect(keys.some((m) => m.includes("'API_TOKEN'"))).toBe(true);
  });
});

// Scanned files can come from a pull request, so a line built to make a
// pattern backtrack must not stall a scan or a CI run.
const ADVERSARIAL_LENGTH = 200_000;
const TIME_LIMIT_MS = 1000;

const adversarialInputs = [
  { name: "a run of a", text: "a".repeat(ADVERSARIAL_LENGTH) },
  { name: "a run of sk-", text: "sk-".repeat(ADVERSARIAL_LENGTH / 3) },
  { name: "AKIA repeated", text: "AKIA".repeat(ADVERSARIAL_LENGTH / 4) },
  {
    name: "short sk- tokens",
    text: `sk-${"a1".repeat(9)} `.repeat(ADVERSARIAL_LENGTH / 22),
  },
  { name: "a scheme-like run", text: "a.".repeat(ADVERSARIAL_LENGTH / 2) },
  { name: "digits and dots", text: "1.".repeat(ADVERSARIAL_LENGTH / 2) },
  {
    name: "repeated schemes",
    text: "http://".repeat(Math.floor(ADVERSARIAL_LENGTH / 7)),
  },
  {
    name: "repeated URLs with a query",
    text: "https://a?".repeat(ADVERSARIAL_LENGTH / 10),
  },
  {
    name: "ampersands in a query",
    text: `https://a?${"&".repeat(ADVERSARIAL_LENGTH)}`,
  },
  {
    name: "parentheses in a URL query",
    text: `https://a?${"()".repeat(ADVERSARIAL_LENGTH / 2)}`,
  },
  {
    name: "repeated URLs with parentheses",
    text: "https://(a)?(b)".repeat(ADVERSARIAL_LENGTH / 15),
  },
  { name: "repeated -u flags", text: "-u a ".repeat(ADVERSARIAL_LENGTH / 5) },
  {
    name: "repeated attached -u values",
    text: "-ua:b ".repeat(ADVERSARIAL_LENGTH / 6),
  },
  {
    name: "a long attached -u value",
    text: `-u${"a:".repeat(ADVERSARIAL_LENGTH / 2)}`,
  },
  { name: "spaces after -u", text: `-u${" ".repeat(ADVERSARIAL_LENGTH)}` },
  {
    name: "repeated header openers",
    text: '"A: b '.repeat(ADVERSARIAL_LENGTH / 6),
  },
  {
    name: "repeated cookie header openers",
    text: '"Cookie: a=b; '.repeat(ADVERSARIAL_LENGTH / 14),
  },
  {
    name: "spaces in a cookie header",
    text: `"Cookie:${" ".repeat(ADVERSARIAL_LENGTH)}`,
  },
  { name: "spaces in a header", text: `"A:${" ".repeat(ADVERSARIAL_LENGTH)}` },
  { name: "pairs on one line", text: "A: b ".repeat(ADVERSARIAL_LENGTH / 5) },
  { name: "many mapping lines", text: "A: b\n".repeat(ADVERSARIAL_LENGTH / 5) },
  {
    name: "secret lines with comments",
    text: "  PASSWORD: x # c\n".repeat(ADVERSARIAL_LENGTH / 17),
  },
  {
    name: "at signs after a scheme",
    text: `http://${"a@".repeat(ADVERSARIAL_LENGTH / 2)}`,
  },
  {
    name: "repeated schemes with an at sign",
    text: "a://a@".repeat(ADVERSARIAL_LENGTH / 6),
  },
  { name: "a run of dashes", text: "-".repeat(ADVERSARIAL_LENGTH) },
  { name: "list markers", text: "- ".repeat(ADVERSARIAL_LENGTH / 2) },
  {
    name: "spaces before a key",
    text: `${" ".repeat(ADVERSARIAL_LENGTH)}A: b`,
  },
  {
    name: "spaces after a key",
    text: `PASSWORD:${" ".repeat(ADVERSARIAL_LENGTH)}`,
  },
  {
    name: "spaces after a value",
    text: `PASSWORD: x${" ".repeat(ADVERSARIAL_LENGTH)}y`,
  },
  { name: "many ENV lines", text: "ENV a b\n".repeat(ADVERSARIAL_LENGTH / 8) },
  {
    name: "ENV repeated on a line",
    text: "ENV a ".repeat(ADVERSARIAL_LENGTH / 6),
  },
  { name: "spaces after ENV", text: `ENV${" ".repeat(ADVERSARIAL_LENGTH)}` },
  { name: "a long ENV key", text: `ENV ${"a".repeat(ADVERSARIAL_LENGTH)}` },
  {
    name: "spaces after an ENV key",
    text: `ENV a${" ".repeat(ADVERSARIAL_LENGTH)}`,
  },
  {
    name: "spaces before ENV",
    text: `${" ".repeat(ADVERSARIAL_LENGTH)}ENV a b`,
  },
  {
    name: "a long config set key",
    text: `config set ${"a".repeat(ADVERSARIAL_LENGTH)}`,
  },
  {
    name: "many flags after config set",
    text: `config set ${"-a ".repeat(ADVERSARIAL_LENGTH / 3)}`,
  },
  {
    name: "an unclosed quote after a config set key",
    text: `config set token "${"a ".repeat(ADVERSARIAL_LENGTH / 2)}`,
  },
  {
    name: "repeated config set leads with a flag",
    text: "config set -a ".repeat(ADVERSARIAL_LENGTH / 14),
  },
  {
    name: "repeated config set leads with an unclosed quote",
    text: `config set token "a ${"config set token 'a ".repeat(ADVERSARIAL_LENGTH / 21)}`,
  },
  {
    name: "spaces between config and set",
    text: `config${" ".repeat(ADVERSARIAL_LENGTH)}set token a`,
  },
  {
    name: "config without set",
    text: "config ".repeat(ADVERSARIAL_LENGTH / 7),
  },
  {
    name: "line continuations between config and set",
    text: `config${" \\\n".repeat(ADVERSARIAL_LENGTH / 3)}set token a`,
  },
  {
    name: "line continuations after config set",
    text: `config set${" \\\n".repeat(ADVERSARIAL_LENGTH / 3)}token a`,
  },
  {
    name: "repeated config set leads with a key and --",
    text: "config set token -- ".repeat(ADVERSARIAL_LENGTH / 20),
  },
  {
    name: "a backslash and a run of blanks",
    text: `config set token \\${" \t".repeat(ADVERSARIAL_LENGTH / 2)}a`,
  },
  {
    name: "line continuations with trailing blanks after config set",
    text: `config set${" \\ \t\n".repeat(ADVERSARIAL_LENGTH / 5)}token a`,
  },
];

describe("redactSecrets on a long adversarial line", () => {
  test.each(adversarialInputs)(
    "finishes 200,000 characters of $name within a second",
    ({ text }) => {
      const milliseconds = cpuMilliseconds(() => {
        redactSecrets(text);
      });

      expect(milliseconds).toBeLessThan(TIME_LIMIT_MS);
    }
  );
});

describe("provider token masking on a long line", () => {
  test("a 200,000 character run of a is masked or kept within a second", () => {
    const text = "a".repeat(ADVERSARIAL_LENGTH);

    const milliseconds = cpuMilliseconds(() => {
      expect(redactSecrets(text)).toBe(text);
      expect(redactSecrets(`sk-1${text}`)).toBe("***");
      expect(redactSecrets(`sk-${text}`)).toBe(`sk-${text}`);
    });

    expect(milliseconds).toBeLessThan(TIME_LIMIT_MS);
  });
});

// The key patterns run on every `ENV`, `ARG` and Compose environment key of
// a scanned file, so a key built to make them backtrack must stay fast. A
// pattern that backtracks takes more than a minute on these texts.
const STRICT_TIME_LIMIT_MS = 250;

const adversarialKeys = [
  { name: "underscores", text: "_".repeat(ADVERSARIAL_LENGTH) },
  { name: "repeated a_", text: "a_".repeat(ADVERSARIAL_LENGTH / 2) },
  { name: "repeated token_", text: "token_".repeat(ADVERSARIAL_LENGTH / 6) },
  { name: "repeated max_", text: "max_".repeat(ADVERSARIAL_LENGTH / 4) },
  {
    name: "repeated descriptor words",
    text: "_expires_in".repeat(ADVERSARIAL_LENGTH / 11),
  },
  { name: "a run of a", text: "a".repeat(ADVERSARIAL_LENGTH) },
];

describe("isSecretKey on a long key", () => {
  test.each(adversarialKeys)(
    "finishes 200,000 characters of $name within 250 ms",
    ({ text }) => {
      const milliseconds = leastCpuMilliseconds(() => {
        isSecretKey(text);
      });

      expect(milliseconds).toBeLessThan(STRICT_TIME_LIMIT_MS);
    }
  );
});

const adversarialUrls = [
  { name: "a run of a", text: "a".repeat(ADVERSARIAL_LENGTH) },
  { name: "a scheme-like run", text: "a.".repeat(ADVERSARIAL_LENGTH / 2) },
  {
    name: "repeated schemes",
    text: "http://".repeat(Math.floor(ADVERSARIAL_LENGTH / 7)),
  },
  {
    name: "a long user part",
    text: `http://${"a:".repeat(ADVERSARIAL_LENGTH / 2)}`,
  },
  {
    name: "a long user part before the at sign",
    text: `http://${"a:".repeat(ADVERSARIAL_LENGTH / 2)}@h`,
  },
  {
    name: "repeated user parts",
    text: "https://a:".repeat(ADVERSARIAL_LENGTH / 10),
  },
  {
    name: "repeated URLs with a password",
    text: "https://u:p@h ".repeat(ADVERSARIAL_LENGTH / 14),
  },
  { name: "colons", text: `http://${":".repeat(ADVERSARIAL_LENGTH)}@h` },
  { name: "at signs", text: `http://${"@".repeat(ADVERSARIAL_LENGTH)}` },
  {
    name: "user parts that each end in an at sign",
    text: `http://${"a@".repeat(ADVERSARIAL_LENGTH / 2)}`,
  },
  {
    name: "user parts that each end in an at sign, then a letter",
    text: `http://${"a@".repeat(ADVERSARIAL_LENGTH / 2)}a`,
  },
  {
    name: "repeated schemes with an at sign",
    text: "a://a@".repeat(ADVERSARIAL_LENGTH / 6),
  },
  {
    name: "a query full of at signs",
    text: `http://h?${"a@".repeat(ADVERSARIAL_LENGTH / 2)}`,
  },
  {
    name: "a long dollar password",
    text: `http://u:${"$".repeat(ADVERSARIAL_LENGTH)}@h`,
  },
  {
    name: "a long percent password",
    text: `http://u:${"%".repeat(ADVERSARIAL_LENGTH)}@h`,
  },
  {
    name: "a long brace password",
    text: `http://u:${"{".repeat(ADVERSARIAL_LENGTH)}@h`,
  },
  {
    name: "a long hash password",
    text: `http://u:${"#".repeat(ADVERSARIAL_LENGTH)}@h`,
  },
  {
    name: "spaces after the scheme",
    text: `http://${" ".repeat(ADVERSARIAL_LENGTH)}`,
  },
];

describe("findUrlPasswords on a long line", () => {
  test.each(adversarialUrls)(
    "finishes 200,000 characters of $name within 250 ms",
    ({ text }) => {
      const milliseconds = leastCpuMilliseconds(() => {
        findUrlPasswords("DATABASE_URL", text);
      });

      expect(milliseconds).toBeLessThan(STRICT_TIME_LIMIT_MS);
    }
  );
});

const TECNATIVA = "tecnativa/docker-socket-proxy:0.3.0";
const WOLLOMATIC = "wollomatic/socket-proxy:1.8";

const adversarialProxies = [
  {
    name: "a long POST value",
    service: {
      environment: { CONTAINERS: 1, POST: "0".repeat(ADVERSARIAL_LENGTH) },
      image: TECNATIVA,
    },
  },
  {
    name: "a long signed POST value",
    service: {
      environment: { CONTAINERS: 1, POST: "+".repeat(ADVERSARIAL_LENGTH) },
      image: TECNATIVA,
    },
  },
  {
    name: "a long -allowPOST regex",
    service: {
      command: [`-allowPOST=${"a".repeat(ADVERSARIAL_LENGTH)}`],
      image: WOLLOMATIC,
    },
  },
  {
    name: "a run of quotes",
    service: { command: "'".repeat(ADVERSARIAL_LENGTH), image: WOLLOMATIC },
  },
  {
    name: "repeated -allowPOST flags with no value",
    service: {
      command: "-allowPOST ".repeat(ADVERSARIAL_LENGTH / 11),
      image: WOLLOMATIC,
    },
  },
  {
    name: "repeated -allowPUT flags with an empty pattern",
    service: {
      command: "-allowPUT '' ".repeat(ADVERSARIAL_LENGTH / 13),
      image: WOLLOMATIC,
    },
  },
  {
    name: "a long list of empty tokens",
    service: {
      command: Array.from({ length: ADVERSARIAL_LENGTH / 2 }, () => ""),
      image: WOLLOMATIC,
    },
  },
  {
    name: "a long POST value with a swarm section",
    service: {
      environment: { POST: "1", SERVICES: "0".repeat(ADVERSARIAL_LENGTH) },
      image: TECNATIVA,
    },
  },
  {
    name: "a long SP_ALLOW_DELETE_ key",
    service: {
      environment: {
        [`SP_ALLOW_DELETE_${"_".repeat(ADVERSARIAL_LENGTH)}`]: "",
      },
      image: WOLLOMATIC,
    },
  },
  {
    name: "a long SP_ALLOW_POST_ key",
    service: {
      environment: { [`SP_ALLOW_POST_${"_".repeat(ADVERSARIAL_LENGTH)}`]: "" },
      image: WOLLOMATIC,
    },
  },
  {
    name: "a long list entry",
    service: {
      environment: [`POST=${"1".repeat(ADVERSARIAL_LENGTH)}`],
      image: TECNATIVA,
    },
  },
];

describe("socketProxyRisk on a long service", () => {
  test.each(adversarialProxies)(
    "finishes 200,000 characters of $name within 250 ms",
    ({ service }) => {
      const milliseconds = leastCpuMilliseconds(() => {
        socketProxyRisk(service);
      });

      expect(milliseconds).toBeLessThan(STRICT_TIME_LIMIT_MS);
    }
  );
});
