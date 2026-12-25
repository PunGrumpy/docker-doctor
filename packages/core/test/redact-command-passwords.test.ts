import { describe, expect, test } from "bun:test";

import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { cpuMilliseconds } from "./cpu-time";

// The code frame of `--verbose` prints the lines around a finding, so a
// password a command takes as a plain argument reached the terminal and the
// CI log. These commands name the password by position or by a short flag,
// which the secret-key patterns cannot see.
const FAKE = "fakevaluefakevalue1";

const TIMEOUT_MS = 60_000;

describe("redactSecrets on a password a command takes as an argument", () => {
  test.each([
    [
      `docker login -u me -p ${FAKE} registry.test`,
      "docker login -u me -p *** registry.test",
    ],
    [
      `docker login -p${FAKE} registry.test`,
      "docker login -p*** registry.test",
    ],
    [
      `docker  login --username me -p '${FAKE}'`,
      "docker  login --username me -p ***",
    ],
    [`sshpass -p ${FAKE} ssh host true`, "sshpass -p *** ssh host true"],
    [`sshpass -p${FAKE} scp a host:`, "sshpass -p*** scp a host:"],
    [
      `mysql -uroot -p${FAKE} -e 'select 1'`,
      "mysql -uroot -p*** -e 'select 1'",
    ],
    [
      `mysqldump -h db -P 3306 -p${FAKE} app`,
      "mysqldump -h db -P 3306 -p*** app",
    ],
    [`mariadb -p${FAKE}`, "mariadb -p***"],
    [`redis-cli -h cache -a ${FAKE} ping`, "redis-cli -h cache -a *** ping"],
    [`redis-server --requirepass ${FAKE}`, "redis-server --requirepass ***"],
    [
      `redis-server --masterauth ${FAKE} --port 6380`,
      "redis-server --masterauth *** --port 6380",
    ],
    [`echo 'root:${FAKE}' | chpasswd`, "echo 'root:***' | chpasswd"],
    [`echo "app:${FAKE}" | sudo chpasswd`, 'echo "app:***" | sudo chpasswd'],
    [`echo root:${FAKE}|chpasswd`, "echo root:***|chpasswd"],
    [
      `printf 'root:${FAKE}\\n' | chpasswd -e`,
      "printf 'root:***\\n' | chpasswd -e",
    ],
    [`mysql -u root -p'fake value 1' app`, "mysql -u root -p*** app"],
    [`sshpass -p"fake;value1" ssh host`, "sshpass -p*** ssh host"],
    [`echo 'root:fake value 1' | chpasswd`, "echo 'root:***' | chpasswd"],
    [`echo "root:fake;value1" | chpasswd`, 'echo "root:***" | chpasswd'],
    [
      String.raw`printf "root:$ROOT_PASSWORD\napp:fakevalue1\n" | chpasswd`,
      String.raw`printf "root:$ROOT_PASSWORD\napp:***\n" | chpasswd`,
    ],
    [`mysql -p'fake'value1 app`, "mysql -p*** app"],
    [
      `docker login -p 'fake'value1 registry.test`,
      "docker login -p *** registry.test",
    ],
    [`mysql -p"fake value"1 app`, "mysql -p*** app"],
    ["PONG=$(redis-cli -a fakevalue1)", "PONG=$(redis-cli -a ***)"],
    ["sshpass -P -p: -p fakevalue1 ssh host", "sshpass -P -p: -p *** ssh host"],
    [
      `printf '${"user:$A\\n".repeat(60)}root:fakevalue1\\n' | chpasswd`,
      `printf '${"user:$A\\n".repeat(60)}root:***\\n' | chpasswd`,
    ],
    [
      String.raw`mysql -p"fake \" value1" -e "select 1"`,
      'mysql -p*** -e "select 1"',
    ],
    [String.raw`mysql -pfake\>value1 app`, "mysql -p*** app"],
    [String.raw`redis-cli -a fake\)value1 ping`, "redis-cli -a *** ping"],
    [
      'docker login -u me -p "fakevalue1">/dev/null 2>&1',
      "docker login -u me -p ***>/dev/null 2>&1",
    ],
    [
      String.raw`mysql -p"fake\"value1" -e "select 1"`,
      'mysql -p*** -e "select 1"',
    ],
    [
      `aws configure set aws_secret_access_key ${FAKE}`,
      "aws configure set aws_secret_access_key ***",
    ],
  ])("masks %s", (text, masked) => {
    expect(redactSecrets(text)).toBe(masked);
  });

  test("masks the password of each command on a line", () => {
    expect(
      redactSecrets(
        `RUN sshpass -p ${FAKE} ssh host true && echo 'root:${FAKE}' | chpasswd`
      )
    ).toBe("RUN sshpass -p *** ssh host true && echo 'root:***' | chpasswd");
  });

  test("masks a Compose command", () => {
    expect(
      redactSecrets(`    command: redis-server --requirepass ${FAKE}`)
    ).toBe("    command: redis-server --requirepass ***");
  });

  test.each([
    "ssh -p 2222 host",
    "docker run -p 8080:80 nginx",
    "mkdir -p /app/data",
    "docker login registry.test && mkdir -p /app",
    "docker login -u me -p $REGISTRY_PASSWORD registry.test",
    'sshpass -p "$SSH_PASSWORD" ssh host',
    "sshpass -e ssh -p 2222 host",
    "sshpass -f /run/secrets/pw ssh -p 2222 host",
    "echo $REGISTRY_PASSWORD | docker login -u me --password-stdin",
    "mysql -u root -p app",
    "mysql -P 3306 -h db app",
    "redis-cli -a $REDIS_PASSWORD ping",
    'redis-server --requirepass "$REDIS_PASSWORD"',
    'echo "root:$ROOT_PASSWORD" | chpasswd',
    "echo 'key:value' | tee /etc/app.conf",
    "echo host:8080 | xargs curl",
    "aws configure set default.region eu-west-1",
    "RUN docker login\nRUN mkdir -p /app",
    "RUN redis-cli\nRUN ls -a /tmp",
    "sh -c 'mysql -p\"$DB_PASSWORD\" app'",
    "sh -c 'mysql -p\"$DB_PASSWORD\"'",
    "sh -c 'mysql -u root -p' && echo 'hi'",
    "sh -c 'mysql -u root -p'",
    "cat /run/secrets/pw | sed 's/^/root:/' | chpasswd",
    'docker login -u me -p "$REGISTRY_PASSWORD">/dev/null 2>&1',
    'mysql -p"$DB_PASSWORD">/dev/null',
    'OUT=$(mysql -p"$DB_PASSWORD")',
    'PONG=$(redis-cli -a "$REDIS_PASSWORD") && test "$PONG" = PONG',
    String.raw`CMD ["sh", "-c", "redis-server --requirepass '$REDIS_PASSWORD'"]`,
  ])("leaves %s as written", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });

  test("keeps the port of the ssh command sshpass runs", () => {
    expect(redactSecrets(`sshpass -p ${FAKE} ssh -p 2222 host`)).toBe(
      "sshpass -p *** ssh -p 2222 host"
    );
  });
});

describe("redactSecretLines on a command password below a continuation", () => {
  test.each([
    [
      ["RUN docker login -u me -p \\", `    ${FAKE} registry.test`],
      ["RUN docker login -u me -p \\", "    *** registry.test"],
    ],
    [
      ["RUN redis-server --requirepass \\", `    ${FAKE}`],
      ["RUN redis-server --requirepass \\", "    ***"],
    ],
    [
      [`RUN echo 'root:${FAKE}' \\`, "    | chpasswd"],
      ["RUN echo 'root:***' \\", "    | chpasswd"],
    ],
    [
      ["RUN aws configure set \\", `    aws_secret_access_key ${FAKE}`],
      ["RUN aws configure set \\", "    aws_secret_access_key ***"],
    ],
  ])("masks %j", (lines, masked) => {
    expect(redactSecretLines(lines)).toEqual(masked);
  });
});

type Layout = (accounts: string[]) => string[];

// The password stands as the quotes around the list need it.
const ACCOUNT_LISTS: readonly [string, string, Layout][] = [
  [
    "single quotes",
    FAKE,
    (accounts) => [`RUN printf '${accounts.join("\\n")}' | chpasswd`],
  ],
  [
    "double quotes",
    FAKE,
    (accounts) => [`RUN printf "${accounts.join("\\n")}" | sudo chpasswd`],
  ],
  [
    "a script in quotes",
    FAKE,
    (accounts) => [`RUN sh -c 'printf "${accounts.join("\\n")}" | chpasswd'`],
  ],
  [
    "a continued string",
    FAKE,
    (accounts) => [
      'RUN echo "\\',
      ...accounts.map((account) => `${account}\\n\\`),
      '" | chpasswd',
    ],
  ],
  [
    "a heredoc",
    FAKE,
    (accounts) =>
      `RUN <<EOF\necho "${accounts.join("\n")}" | chpasswd\nEOF`.split("\n"),
  ],
  [
    "single quotes that each password holds too",
    String.raw`fake'\''value1`,
    (accounts) => [`RUN printf '${accounts.join("\\n")}' | chpasswd`],
  ],
  [
    "double quotes that each password holds too",
    String.raw`fake\"value1`,
    (accounts) => [`RUN printf "${accounts.join("\\n")}" | chpasswd`],
  ],
  [
    "two kinds of quotes",
    FAKE,
    (accounts) => [
      `RUN printf '${accounts.join("\\n")}\\n'"${accounts.join("\\n")}" | chpasswd`,
    ],
  ],
  [
    "quotes in front of a quoted variable",
    FAKE,
    (accounts) => [
      `RUN printf '${accounts.join("\\n")}\\nlast:'"$LAST" | chpasswd`,
    ],
  ],
  [
    "quotes in front of a variable",
    FAKE,
    (accounts) => [
      `RUN printf '${accounts.join("\\n")}\\nlast:'$LAST | chpasswd`,
    ],
  ],
];

describe("a long text in front of a pipe to chpasswd", () => {
  test.each(ACCOUNT_LISTS)(
    "hides each password of 200 accounts in %s",
    (_name, password, layout) => {
      const accountsWith = (value: string): string[] =>
        layout(
          Array.from({ length: 200 }, (_item, index) => `user${index}:${value}`)
        );

      expect(redactSecretLines(accountsWith(password))).toEqual(
        accountsWith("***")
      );
    }
  );

  test.each([
    ["without quotes", ""],
    ["with quotes at its end", '"fake value"'],
  ])("hides a password of 2,000 characters %s", (_name, end) => {
    expect(
      redactSecretLines([
        `RUN echo root:${"fakevalue1".repeat(200)}${end} | chpasswd`,
      ])
    ).toEqual(["RUN echo root:*** | chpasswd"]);
  });
});

// A seeded generator, so a failure names the seed that reproduces it.
const random = (seed: number) => {
  let state = seed;

  return (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) % 4_294_967_296;

    return Math.abs(state) / 4_294_967_296;
  };
};

const CANARY = "canaryvalue9canaryvalue9";

const WITH_PASSWORD: readonly (readonly string[])[] = [
  ["docker", "login", "-u", "me", "-p", CANARY, "registry.test"],
  ["docker", "login", `-p${CANARY}`],
  ["sshpass", "-p", CANARY, "ssh", "-p", "2222", "host"],
  ["mysql", "-h", "db", "-uroot", `-p${CANARY}`, "app"],
  ["redis-cli", "-a", CANARY, "ping"],
  ["redis-server", "--requirepass", CANARY],
  ["echo", `'root:${CANARY}'`, "|", "chpasswd"],
  ["aws", "configure", "set", "aws_secret_access_key", CANARY],
];

const AROUND = [
  "set -eux",
  "apt-get update",
  "mkdir -p /app",
  "ssh -p 2222 host true",
  "cd /tmp",
  "true",
];

describe("a password argument in a generated RUN instruction", () => {
  test("never survives the mask, on one line or continued", () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const next = random(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(next() * items.length)];

      const words = pick(WITH_PASSWORD);

      // Each gap between two words is a space or a continuation.
      const command = words
        .map((word, index) => {
          if (index === 0) {
            return word;
          }

          return next() < 0.3 ? ` \\\n    ${word}` : ` ${word}`;
        })
        .join("");

      const text = `RUN ${pick(AROUND)} && ${command} && ${pick(AROUND)}`;
      const masked = redactSecretLines(text.split("\n")).join("\n");

      expect({ masked: masked.includes(CANARY), seed, text }).toEqual({
        masked: false,
        seed,
        text,
      });
      expect(masked.split("\n")).toHaveLength(text.split("\n").length);
      expect(masked).toContain("RUN ");
    }
  });
});

describe("the command password scan on a long line", () => {
  test.each([
    ["sshpass with no flag", "sshpass "],
    ["an entry that pipes nowhere", "echo a:b "],
    ["a pipe to chpasswd with no entry", "| chpasswd "],
    ["an entry piped to chpasswd", "echo a:$B | chpasswd; "],
    ["docker login before one open quote", "docker login "],
  ])("reads %s 20,000 times in linear time", (_name, unit) => {
    const text = `${unit.repeat(20_000)}"${"x ".repeat(20_000)}`;

    const milliseconds = cpuMilliseconds(() => {
      redactSecrets(text);
    });

    expect(milliseconds).toBeLessThan(1000);
  });

  test.each([
    [
      "accounts in a string that never closes",
      'printf "',
      String.raw`user:fake1\n`,
      String.raw`\"`,
    ],
    ["strings in one password", "echo root:", `'fake'"value"`, ""],
    [
      "escaped quotes in one password",
      "echo root:'",
      String.raw`fake'\''`,
      "'",
    ],
    [
      "pipes behind two strings",
      "true",
      String.raw`; echo 'a:b\na:'"$B" | chpasswd`,
      "",
    ],
  ])(
    "reads 20,000 %s in linear time",
    (_name, start, unit, end) => {
      const text = `${start}${unit.repeat(20_000)}${end} | chpasswd`;

      const milliseconds = cpuMilliseconds(() => {
        redactSecrets(text);
      });

      expect(milliseconds).toBeLessThan(3000);
    },
    TIMEOUT_MS
  );
});
