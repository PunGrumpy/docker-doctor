import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { orderLayers } from "../src/rules/performance";
import { cpuNow } from "./cpu-time";

const report = (...lines: string[]) =>
  orderLayers.check(
    parseDockerfile(["FROM debian:12-slim", ...lines].join("\n")),
    "Dockerfile"
  );

const afterCopy = (run: string) => report("COPY . .", `RUN ${run}`);

describe("order-layers: install commands after COPY . .", () => {
  test.each([
    "pip3 install -r requirements.txt",
    "go mod download",
    "go mod download -x",
    "bundle install",
    "bundle config set without dev && bundle install --jobs 4",
    "npm i",
    "npm i -g pnpm",
    "yarn",
    "yarn --frozen-lockfile",
    "cd app && yarn",
    "(cd app && npm i)",
    "NODE_ENV=production npm i",
    'GOFLAGS="-mod=mod -x" GOPROXY=direct go mod download',
    "--mount=type=cache,target=/root/.npm npm i",
    "<<EOF\nset -e\nnpm i\nEOF",
    "<<EOF\npip3 install -r requirements.txt\nEOF",
    "<<EOF\n# don't reinstall\nnpm i\nEOF",
    "bash -e <<'EOF'\nset -x\nnpm i\nEOF",
    "cd app; /bin/sh <<EOF\ngo mod download\nEOF",
    "if [ -f yarn.lock ]; then yarn --frozen-lockfile; fi",
    "if [ -f go.mod ]; then go mod download; fi",
    "{ go mod download; }",
    "env CI=1 npm i",
    "sudo pip3 install flask",
    "/usr/local/bin/pip3 install flask",
    "/usr/bin/env npm i",
    '["pip3", "install", "flask"]',
    "yarn --network-timeout 100000",
    "yarn --cwd app --frozen-lockfile",
    "yarn --frozen-lockfile 2>/dev/null",
    "yarn --frozen-lockfile > /dev/null",
    'echo "bun install" > /setup.sh',
  ])("RUN %s is reported", (run) => {
    expect(afterCopy(run)).toHaveLength(1);
  });

  test.each([
    "./pip3 install flask",
    "/app/pip3 install flask",
    "yarn build",
    "yarn run build",
    "yarn start",
    "yarn --version",
    "yarn -v",
    "yarn --offline --help",
    "yarn --cwd app build",
    "yarn --network-timeout 100000 build",
    "yarn build > /dev/null",
    "npm init -y",
    "npm info x",
    "go mod tidy",
    "go build ./...",
    "bundle exec rake",
    "pip3 list",
    "apt-get install -y yarn",
    "corepack enable yarn",
    'echo "npm i"',
    "echo npm i",
    'echo "done && yarn"',
    "cat <<EOF > /setup.sh\ncd /app; npm i\nEOF",
  ])("RUN %s is not reported", (run) => {
    expect(afterCopy(run)).toHaveLength(0);
  });

  // The `#` is a part of a word, so the install behind it runs.
  test.each([
    String.raw`sed -i /^\ #/d requirements.txt`,
    String.raw`cat foo\ #tag`,
    `test -n "$(grep -v " #" f)"`,
    String.raw`test don\'t 'a # b'`,
    String.raw`test $'it\'s # x'`,
    `test \${L:- #}`,
    "test $#",
    "cat a#b",
  ])("RUN %s && pip install -r is reported", (command) => {
    const install = "pip install --no-cache-dir -r requirements.txt";

    expect(afterCopy(`${command} && ${install}`)).toHaveLength(1);
    expect(afterCopy(`${command} && npm ci`)).toHaveLength(1);
  });

  test("a sed of a comment counts as an install before the copy", () => {
    const run = String.raw`RUN sed -i /^\ #/d a && pip install -r requirements.txt`;

    expect(report(run, "COPY . .", "RUN pip install .")).toEqual([]);
  });

  // `/usr/local/bin/pip3` can belong to another Python than `pip3`.
  test.each([
    "/usr/bin/pip3 install --no-deps .",
    "/usr/local/bin/pip3 install --no-deps /tmp/tool.whl",
    "/usr/local/bin/pip3 install poetry",
    "/usr/bin/pip3 install flask",
  ])("RUN %s before the copy hides no install behind it", (run) => {
    for (const install of ["pip install .", "pip3 install ."]) {
      const reports = report(`RUN ${run}`, "COPY . .", `RUN ${install}`);

      expect(reports.map(({ line }) => line)).toEqual([4]);
    }
  });

  test.each([
    ["install -r requirements.txt", 0],
    ["install flask", 0],
    ["install --upgrade pip", 1],
    ["install --no-deps /tmp/tool.whl", 1],
    ["install --help", 1],
  ])(
    "/usr/bin/pip3 %s before the copy leaves %d reports",
    (words, expected) => {
      const pip = "/usr/bin/pip3";
      const install = `RUN ${pip} install .`;

      expect(report(`RUN ${pip} ${words}`, "COPY . .", install)).toHaveLength(
        expected
      );
      expect(
        report(`RUN ${pip} ${words}`, "FROM debian", "COPY . .", install)
      ).toHaveLength(1);
    }
  );

  test("a list of packages is in place whatever path pip3 has", () => {
    for (const [first, second] of [
      ["pip3", "/usr/local/bin/pip3"],
      ["/usr/local/bin/pip3", "pip3"],
      ["/usr/local/bin/pip3", "pip"],
    ]) {
      expect(
        report(
          `RUN ${first} install -r requirements.txt`,
          "COPY . .",
          `RUN ${second} install .`
        )
      ).toEqual([]);
    }
  });

  // Only pip has an install that an earlier one can hide.
  test.each([
    ["npm ci", "npm ci"],
    ["npm install", "npm i"],
    ["yarn install", "yarn"],
    ["pnpm install", "pnpm install"],
    ["bun install", "bun install"],
    ["go mod download", "go mod download"],
    ["bundle install", "bundle install"],
    ["cargo fetch", "cargo fetch"],
  ])("RUN %s before the copy hides no install behind it", (first, second) => {
    for (const folder of ["", "/usr/local/bin/"]) {
      expect(
        report(`RUN ${folder}${first}`, "COPY . .", `RUN ${second}`)
      ).toHaveLength(1);
    }
  });

  // The first install may have left the dependencies out, so a note keeps the
  // finding, as an install by path does.
  test.each([
    "pip install --no-deps /tmp/tool.whl",
    "/usr/bin/pip install --no-deps .",
    "./pip install --no-deps .",
    "pip install --no-deps -r requirements.txt",
    "pip3 install poetry",
  ])("RUN %s before the copy hides no install with a note", (run) => {
    expect(
      report(`RUN ${run}`, "COPY . .", "RUN pip install . # the app")
    ).toHaveLength(1);
    expect(
      report(`RUN ${run}`, "COPY . .", "RUN pip install . && true # the app")
    ).toEqual([]);
  });

  test.each([
    "pip install -r requirements.txt",
    "pip3 install --no-cache-dir -r requirements.txt # locked",
    "pip install --requirement=requirements.txt",
  ])("RUN %s before the copy hides an install with a note", (run) => {
    const install = "RUN pip install . # the app";

    expect(report(`RUN ${run}`, "COPY . .", install)).toEqual([]);
    expect(
      report(
        `RUN ${run}`,
        "FROM python:3.12",
        "RUN pip install --no-deps .",
        "COPY . .",
        install
      )
    ).toHaveLength(1);
  });

  test.each([
    "echo x\u00A0#1 && pip3 install --no-deps /tmp/tool.whl",
    "echo x\u00A0#1 && pip3 install --no-deps /tmp/tool.whl && cat <<EOF\na\nEOF",
    "<<EOF\necho x\u00A0#1 && pip3 install --no-deps /tmp/tool.whl\nEOF",
  ])("the install behind an odd blank and a # hides none: %j", (run) => {
    expect(report(`RUN ${run}`, "COPY . .", "RUN pip3 install .")).toHaveLength(
      1
    );
  });

  test.each([
    `pip3 install -r requirements.txt && echo "x\u00A0#note"`,
    `echo "x\u00A0#note" && pip3 install -r requirements.txt`,
    `pip3 install -r requirements.txt && echo x\u00A0#note`,
    `<<EOF\npip3 install -r requirements.txt\necho "x\u00A0#note"\nEOF`,
  ])("RUN %j installs the dependencies before the copy", (run) => {
    expect(report(`RUN ${run}`, "COPY . .", "RUN pip3 install .")).toEqual([]);
  });

  test("a note behind a command is no part of it", () => {
    expect(afterCopy("pip install --no-deps . # the app itself")).toEqual([]);
    expect(afterCopy("true # and not npm ci")).toEqual([]);
    expect(afterCopy("npm ci # from the lockfile")).toHaveLength(1);
    expect(afterCopy("echo '# deps' && npm ci")).toHaveLength(1);
    expect(afterCopy('["sh", "-c", "# deps\\nnpm ci"]')).toHaveLength(1);
    expect(afterCopy("<<EOF\n# deps\nnpm ci\nEOF")).toHaveLength(1);
  });

  // `args` holds a heredoc on one line, and an exec form can start any program, so
  // a cut at the `#` would take the install with it.
  test.each([
    "<<EOF\n# deps\npip install -r requirements.txt\nEOF",
    '["cmd", "/C", "echo #1 && pip install -r requirements.txt"]',
    '["pwsh", "-Command", "<# deps #> pip install -r requirements.txt"]',
  ])("the # in it hides no install: %j", (run) => {
    expect(afterCopy(run)).toHaveLength(1);
  });

  // A shell splits words at a space, a tab and a line break only.
  test.each(["\u00A0", "\r", "\v", "\f", "\u2003", "\uFEFF"])(
    "a # behind %j is a part of the word",
    (blank) => {
      expect(afterCopy(`echo x${blank}#1 && npm ci`)).toHaveLength(1);
      expect(afterCopy(`echo x${blank}#1 && npm i`)).toHaveLength(1);
      expect(afterCopy(`a=(x${blank}#1) && npm i`)).toHaveLength(1);
      expect(afterCopy(`a=(x ${blank}#1) && npm i`)).toHaveLength(1);
    }
  );

  test.each([" ", "\t"])("a # behind %j starts a comment", (blank) => {
    expect(afterCopy(`echo x${blank}#1 && npm ci`)).toEqual([]);
  });

  test("a carriage return at the end of a line in a heredoc is no part of it", () => {
    for (const end of ["\r\n", "\r\r\n"]) {
      expect(afterCopy(["<<EOF", "npm i", "EOF"].join(end))).toHaveLength(1);
    }
  });

  test.each([
    'sh -c "npm install"',
    "bash -c 'cd app && npm ci'",
    'su app -c "yarn install"',
    'sh -c "bun install"',
    'sh -c "pip install flask"',
    'sh -c "cargo fetch"',
  ])("RUN %s is still reported inside quotes", (run) => {
    expect(afterCopy(run)).toHaveLength(1);
  });

  test.each([
    { copy: "src/go.mod src/go.sum ./", install: "go mod download" },
    { copy: "src/go.* ./", install: "go mod download" },
    { copy: "src/go.work src/go.work.sum ./", install: "go mod download" },
    { copy: "src/Gemfile src/Gemfile.lock ./", install: "bundle install" },
  ])("COPY $copy before RUN $install is not reported", (layers) => {
    expect(report(`COPY ${layers.copy}`, `RUN ${layers.install}`)).toEqual([]);
  });

  test("a 200,000 character RUN is checked in linear time", () => {
    const lines = ["A=1 ", "A=1;", "yarn -", "(", "npm i x;"].map((part) =>
      parseDockerfile(
        `FROM node:22\nCOPY . .\nRUN ${part.repeat(200_000 / part.length)}x`
      )
    );

    const start = cpuNow();

    for (const instructions of lines) {
      orderLayers.check(instructions, "Dockerfile");
    }

    // A quadratic scan takes many seconds. The bound is loose because CI
    // runners are several times slower than a developer machine.
    expect(cpuNow() - start).toBeLessThan(2000);
  });
});

describe("order-layers: pip3 gets the same verdict as pip", () => {
  const installs = [
    { expected: 1, install: "install ." },
    { expected: 1, install: "install --upgrade pip" },
    { expected: 1, install: "install --no-deps -r ./requirements.txt" },
    { expected: 1, install: "install --no-deps . flask" },
    { expected: 0, install: "install --no-deps ." },
    { expected: 0, install: "install --no-dependencies -e ." },
    { expected: 0, install: 'install --no-cache-dir --no-deps ".[dev]"' },
  ];

  test.each(
    ["pip", "pip3"].flatMap((pip) =>
      installs.map((entry) => ({ ...entry, pip }))
    )
  )(
    "COPY . . then RUN $pip $install reports $expected",
    ({ expected, install, pip }) => {
      expect(report("COPY . .", `RUN ${pip} ${install}`)).toHaveLength(
        expected
      );
    }
  );

  const projects = [
    { earlier: "install -r requirements.txt", expected: 0, project: "." },
    { earlier: "install flask", expected: 0, project: "-e '.[dev]'" },
    { earlier: "install --upgrade pip flask", expected: 0, project: "." },
    { earlier: "install --upgrade pip", expected: 1, project: "." },
    { earlier: "install -U 'pip>=23,<25' wheel", expected: 1, project: "." },
    { earlier: "install flask", expected: 1, project: "-r ./dev.txt ." },
    { earlier: "install flask", expected: 1, project: "flask" },
  ];

  test.each(
    ["pip", "pip3"].flatMap((before) =>
      ["pip", "pip3"].flatMap((after) =>
        projects.map((entry) => ({ ...entry, after, before }))
      )
    )
  )(
    "RUN $before $earlier, COPY . ., RUN $after install $project reports $expected",
    ({ after, before, earlier, expected, project }) => {
      expect(
        report(
          `RUN ${before} ${earlier}`,
          "COPY . .",
          `RUN ${after} install ${project}`
        )
      ).toHaveLength(expected);
    }
  );
});
