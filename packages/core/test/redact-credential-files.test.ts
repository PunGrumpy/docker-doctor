import { describe, expect, test } from "bun:test";

import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { cpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

// Each `<value>` is where the credential goes. It is as long as a line of a private key.
const VALUE = "FakeKey1".repeat(8);

const COMMANDS = [
  `RUN echo '{"auths":{"ghcr.io":{"auth":"<value>"}}}' > ~/.docker/config.json`,
  String.raw`RUN echo "{\"identitytoken\": \"<value>\"}" > ~/.docker/config.json`,
  `RUN echo '{"user": "me", "password" : "<value>"}' > /app/config.json`,
  `RUN echo "<id>x</id><password><value></password>" > ~/.m2/settings.xml`,
  `RUN echo '<server><password type="plain" ><value></password></server>' > s.xml`,
  String.raw`RUN echo "<password type=\"plain\"><value></password>" > s.xml`,
  "RUN echo '<password type=plain><value></password>' > s.xml",
  "RUN echo '<wsse:Password><value></wsse:Password>' > s.xml",
  String.raw`RUN sed -i 's/<password\/>/<password><value><\/password>/' s.xml`,
  String.raw`RUN printf '[default]\nregion = x\naws_secret_access_key = <value>\n' > ~/.aws/credentials`,
  `RUN echo 'username = me' && echo 'password = <value>' >> ~/.pypirc`,
  "RUN echo machine git.test login me password <value> > ~/.netrc",
  String.raw`RUN printf "user: me\npassword: <value>\n" > /app/config.yml`,
  String.raw`RUN printf "machine git.test\nlogin me\npassword <value>\n" > ~/.netrc`,
  "RUN echo '-----BEGIN RSA PRIVATE KEY-----<value>-----END RSA PRIVATE KEY-----'",
  'RUN if [ -n "$A" ]; then echo token = <value>; else echo hello; fi',
  "RUN echo password = <value> | tee -a app.conf && echo done",
  `RUN python3 -c "import os; token = <value>; print(token, 1)"`,
];

describe("a credential file that a Dockerfile writes", () => {
  test.each(COMMANDS)("hides the credential in %s", (command) => {
    expect(redactSecretLines([command.replace("<value>", VALUE)])).toEqual([
      command.replace("<value>", "***"),
    ]);
  });

  // The shell writes `\$` in double quotes as a `$` that starts no variable.
  test.each([
    String.raw`RUN echo "{\"password\": \"<value>\"}" > /app/config.json`,
    String.raw`RUN printf "[client]\npassword = <value>\n" > ~/.my.cnf`,
    String.raw`RUN printf "user: me\npassword: <value>\n" > /app/config.yml`,
    String.raw`RUN printf "machine git.test\nlogin me\npassword <value>\n" > ~/.netrc`,
  ])("hides a password hash in %s", (command) => {
    const hash = String.raw`\$2y\$10\$${VALUE}`;

    expect(redactSecretLines([command.replace("<value>", () => hash)])).toEqual(
      [command.replace("<value>", "***")]
    );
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

  // A file keeps them as they are, and `API_TOKEN=` hides such a value too.
  test.each([
    ['{"password":"<value>"}', '{"password":"***"}'],
    ["<password><value></password>", "<password>***</password>"],
    ["password = <value>", "password = ***"],
    ["machine h login me password <value>", "machine h login me password ***"],
  ])("hides a value between backticks in %s", (line, shown) => {
    expect(
      redactSecretLines([
        "COPY <<'EOF' /app/file",
        line.replace("<value>", `\`${VALUE}\``),
        "EOF",
      ])
    ).toEqual(["COPY <<'EOF' /app/file", shown, "EOF"]);
  });

  test("hides a setting with a quote in it up to the end of its string", () => {
    expect(
      redactSecretLines([
        `RUN echo 'password = it"s two' >> app.conf && echo "user = me" >> app.conf`,
      ])
    ).toEqual([
      `RUN echo 'password = ***' >> app.conf && echo "user = me" >> app.conf`,
    ]);
  });

  test.each([
    [
      `RUN echo "[default]\\n\\`,
      `aws_secret_access_key = <value>" > ~/.aws/credentials && chmod 600 ~/.aws/credentials`,
    ],
    [
      `RUN printf '[client]\\n\\`,
      String.raw`password = <value>\n' > ~/.my.cnf && apt-get install -y curl`,
    ],
    [
      `RUN mysql -e "UPDATE user SET \\`,
      `  password = <value>" && service mysql stop`,
    ],
  ])("shows the command behind the setting that ends %s", (first, last) => {
    expect(redactSecretLines([first, last.replace("<value>", VALUE)])).toEqual([
      first,
      last.replace(/<value>(?:\\n)?/u, "***"),
    ]);
  });

  test("hides nothing but the value of a setting that ends a string", () => {
    const characters = `aZ09;&|()<>=#,.*?!~ '"\\$`.split("");

    for (let seed = 1; seed <= 500; seed += 1) {
      const random = createRandom(seed);

      const value = `_a${Array.from(
        { length: 12 },
        () => characters[Math.floor(random() * characters.length)]
      ).join("")}`;

      const inDoubleQuotes = value.replaceAll(/["\\$]/gu, "\\$&");
      const inSingleQuotes = value.replaceAll("'", "");

      expect(
        [`password = ${inDoubleQuotes}"`, `password = ${inSingleQuotes}'`].map(
          (setting) =>
            redactSecretLines([
              `RUN echo ${setting.slice(-1)}[default]\\n\\`,
              `${setting} > app.conf && ls -l`,
            ]).at(1)
        )
      ).toEqual([
        `password = ***" > app.conf && ls -l`,
        `password = ***' > app.conf && ls -l`,
      ]);
    }
  });

  test("hides a setting in a heredoc to the end of its line", () => {
    expect(
      redactSecretLines([
        "COPY <<EOF /app.conf",
        "note = it's here \\",
        "password = ab'cd ef",
        "EOF",
      ])
    ).toEqual([
      "COPY <<EOF /app.conf",
      "note = it's here \\",
      "password = ***",
      "EOF",
    ]);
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
    ["password = it's two words", "password = ***"],
    ['password = "two words', "password = ***"],
    ["  password = two words # note", "  password = ***"],
    ["#password = two words", "#password = ***"],
    ["; password = two words", "; password = ***"],
    ["user = me, password = two, id = 1", "user = me, password = *** id = 1"],
    ["if x; then echo token = two; fi", "if x; then echo token = ***; fi"],
    ["const token = get('two words'); run()", "const token = ***); run()"],
    ['token = "$TOKEN" # note', 'token = "$TOKEN" # note'],
  ])("reads the setting %s in a heredoc", (line, shown) => {
    expect(redactSecretLines(["RUN <<EOF", line, "user = me", "EOF"])).toEqual([
      "RUN <<EOF",
      shown,
      "user = me",
      "EOF",
    ]);
  });

  test.each([
    [
      ["<password>", `  ${VALUE}`, "</password>"],
      ["<password>***", "", "</password>"],
    ],
    [
      ["<note>it's here</note>", "<password>", VALUE, "</password>"],
      ["<note>it's here</note>", "<password>***", "", "</password>"],
    ],
    [
      [`<password><![CDATA[${VALUE}]]></password>`, "<id>x</id>"],
      ["<password>***</password>", "<id>x</id>"],
    ],
    [
      ["<password>", `<![CDATA[${VALUE}`, "]]>", "</password>"],
      ["<password>***", "", "", "</password>"],
    ],
    [
      [`<password>${VALUE}<!-- change me --></password>`, "<id>x</id>"],
      ["<password>***</password>", "<id>x</id>"],
    ],
    [
      ["<password>", `<!-- it's "new" -->`, VALUE, "</password>"],
      ["<password>***", "", "", "</password>"],
    ],
    [
      [`<password><![CDATA[a]]]]><![CDATA[>${VALUE}]]></password>`],
      ["<password>***</password>"],
    ],
    [
      [`<password><![CDATA[a<![b<!--${VALUE}]]></password>`],
      ["<password>***</password>"],
    ],
    [
      [`<password><!-- new --><![CDATA[<!--${VALUE}-->]]></password>`],
      ["<password>***</password>"],
    ],
    [
      [`<server><!-- <password>${VALUE}</password> --></server>`],
      ["<server><!-- <password>***</password> --></server>"],
    ],
    [
      [`<password><!-- <password>${VALUE}</password> --></password>`],
      ["<password><!-- <password>***</password> --></password>"],
    ],
    [
      [`<note>x<![CDATA[<password>${VALUE}</password>]]></note>`],
      ["<note>x<![CDATA[<password>***</password>]]></note>"],
    ],
    [
      ["<server>", "<!-- old", "<password>", VALUE, "</password>", "-->"],
      ["<server>", "<!-- old", "<password>***", "", "</password>", "-->"],
    ],
    [
      ["<a>", "<!-- old", "<password>", VALUE, "</password>", "-->", "</a>"],
      ["<a>", "<!-- old", "<password>***", "", "</password>", "-->", "</a>"],
    ],
  ])("hides the text of an element in %j", (lines, shown) => {
    expect(
      redactSecretLines(["COPY <<EOF /settings.xml", ...lines, "EOF"])
    ).toEqual(["COPY <<EOF /settings.xml", ...shown, "EOF"]);
  });

  test.each([
    `RUN echo '{"auth":"$AUTH","password":"\${PW}"}' > config.json`,
    `RUN echo '{"auth":"'"$AUTH"'","password":"'$(cat pw)'"}' > config.json`,
    `RUN echo '<password>'"$PW"'</password>' > settings.xml`,
    `RUN echo '<password><![CDATA['"\${PW}"']]></password>' > settings.xml`,
    `RUN echo '<password>'"$PW"'<!-- from CI --></password>' > settings.xml`,
    "RUN echo '<password><!-- from CI --></password>' > settings.xml",
    String.raw`RUN printf '[client]\npassword = '"$PW"'\nuser = me\n' > ~/.my.cnf`,
    `RUN cat <token && [ "$A" = "b" ] && ls >ordinary.txt </dev/null`,
    "RUN cat <token>ordinary.txt </dev/null",
    `RUN ./run <token PORT="80" >ordinary.txt && cat </dev/null`,
    `RUN echo '{"tokens": "10", "user": "me"}' > config.json`,
    "RUN echo '<password></password><id>x</id>' > settings.xml",
    "RUN cat <token -n >ordinary.txt </dev/null",
    "RUN MODE=a ./run <token PORT=80 >ordinary.txt && cat </dev/null",
    'RUN [ "$TOKEN" = "abc" ] && echo same',
    "RUN echo machine git.test login me password $PW > ~/.netrc",
    String.raw`RUN echo "-----BEGIN PRIVATE KEY-----\n$KEY\n-----END PRIVATE KEY-----"`,
    "RUN test -n password -a x = y",
    `RUN python3 -c "token == 'abc' or exit(1)"`,
    'RUN grep -q "-----BEGIN PRIVATE KEY-----" /etc/ssl/private/server.pem && echo ok',
    "RUN grep -q -- '-----BEGIN RSA PRIVATE KEY-----' certs/production/server2/private/keys/deployment/Main.pem && echo ok",
    `RUN grep -q "-----BEGIN PRIVATE KEY-----" key && echo "${"0123456789abcdef".repeat(4)}  key" | sha256sum -c`,
  ])("leaves %s as written", (line) => {
    expect(redactSecretLines([line])).toEqual([line]);
  });

  test("leaves the lines behind a search for a private key as written", () => {
    const lines = [
      'RUN grep -q "-----BEGIN PRIVATE KEY-----" /etc/ssl/private/server.pem \\',
      "  && apt-get install -y ordinaryword \\",
      "  && echo done",
    ];

    expect(redactSecretLines(lines)).toEqual(lines);
  });
});

const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const KEY_LAYOUTS: ((lines: string[]) => string[])[] = [
  (lines) => ["COPY <<EOF /root/.ssh/id_rsa", ...lines, "EOF"],
  (lines) => [`RUN echo "${lines.join("\\n")}" > key`],
  (lines) => [`RUN echo '${lines.join("' >> key; echo '")}' >> key`],
  (lines) => [
    "RUN printf '%s\\n' \\",
    ...lines.map((line) => `  "${line}" \\`),
    "  > key",
  ],
  (lines) => [`RUN echo "${lines.join("|")}" | tr "|" "\\n" > key`],
  (lines) => [`RUN echo "${lines.join(",")}" | tr , "\\n" > key`],
  (lines) => [`RUN echo "${lines.join("<br>")}" | sed "s/<br>/\\n/g" > key`],
];

const SEEDS = Array.from({ length: 200 }, (_item, index) => index + 1);

// The mask hides a key whole when two keys of the same length look the same.
describe("a private key of any length", () => {
  test.each(SEEDS)("is hidden in every layout, seed %i", (seed) => {
    const random = createRandom(seed);

    const lengths = [
      ...Array.from({ length: 1 + Math.floor(random() * 4) }, () => 64),
      4 + Math.floor(random() * 60),
    ];

    const createKey = (): string[] => [
      "-----BEGIN PRIVATE KEY-----",
      ...lengths.map((length) =>
        Array.from({ length }, () =>
          BASE64.charAt(Math.floor(random() * BASE64.length))
        ).join("")
      ),
      "-----END PRIVATE KEY-----",
    ];

    for (const layout of KEY_LAYOUTS) {
      expect(redactSecretLines(layout(createKey()))).toEqual(
        redactSecretLines(layout(createKey()))
      );
    }
  });
});

const pick = <Item>(items: readonly Item[], random: () => number): Item =>
  items[Math.floor(random() * items.length)];

const FILE_LAYOUTS: ((file: string) => string[])[] = [
  (file) => ["COPY <<EOF /settings.xml", ...file.split("\n"), "EOF"],
  (file) => [
    "RUN <<EOF",
    "cat > settings.xml <<END",
    ...file.split("\n"),
    "END",
    "EOF",
  ],
  (file) => [
    `RUN printf '${file.replaceAll("'", "").replaceAll("\n", "\\n")}' > s.xml`,
  ],
  (file) => [
    `RUN printf "${file.replaceAll('"', '\\"').replaceAll("\n", "\\n")}" > s.xml`,
  ],
];

describe("the text of a secret element in an XML file", () => {
  test.each(SEEDS)("is hidden in every layout, seed %i", (seed) => {
    const random = createRandom(seed);
    const name = pick(["password", "apiToken", "wsse:Password"], random);

    const attribute = pick(
      ["", " type=plain", ' type="plain"', " plain", "\n  id='a'"],
      random
    );

    const [open, close] = pick(
      [
        ["", ""],
        ["<![CDATA[", "]]>"],
        ["<![CDATA[a]]]]><![CDATA[>", "]]>b"],
        ["<![CDATA[<!--", "-->]]>"],
        ["<!-- old -->", ""],
        ["", "<!-- a > b --><!-- c -->"],
      ],
      random
    );

    const gap = pick(["", " ", "\n", "\n    "], random);

    const above = pick(
      ["", "<id>x</id>\n", "<note>it's here</note>\n", "<!-- a > b -->\n"],
      random
    );

    const length = Math.floor(random() * 40);

    const createFile = (): string => {
      const value = Array.from({ length }, () =>
        pick("abcdefXYZ0123456789;&|()#=, ".split(""), random)
      ).join("");

      return `${above}<${name}${attribute}>${gap}${open}v${value}${close}${gap}</${name}>\n<id>y</id>`;
    };

    for (const layout of FILE_LAYOUTS) {
      expect(redactSecretLines(layout(createFile()))).toEqual(
        redactSecretLines(layout(createFile()))
      );
    }
  });
});

describe("the scan for credential files on a long line", () => {
  test.each([
    '"a" ',
    '"a":"',
    "<a>",
    "<a ",
    "<a:",
    "<a>  ",
    "<a><![CDATA[",
    "<a><![CDATA[<a>]]>",
    "<a><![CDATA[<![",
    "<a><![",
    "<a>b</a>",
    "<a><!--<a>b</a>-->",
    "<a><![CDATA[<a>b</a>]]>",
    "<a><!--",
    "<!--<a>-->",
    "<a>b<",
    "a  ",
    "a = ",
    "a = '",
    "password = ",
    'password = "',
    '"password = ',
    "password = 'a'b",
    "#password = a\n",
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

  test.each(["<a>\n", "<a><![CDATA[\n"])(
    "reads %j 10,000 times in a heredoc in linear time",
    (unit) => {
      const lines = unit.repeat(10_000).split("\n");

      const milliseconds = cpuMilliseconds(() => {
        redactSecretLines(["COPY <<EOF /settings.xml", ...lines, "EOF"]);
      });

      expect(milliseconds).toBeLessThan(2000);
    }
  );

  test("reads a key header that never ends in linear time", () => {
    const header = `-----BEGIN ${"PRIVATE KEY ".repeat(20_000)}`;

    const milliseconds = cpuMilliseconds(() => {
      expect(redactSecrets(header)).toBe(header);
    });

    expect(milliseconds).toBeLessThan(2000);
  });
});
