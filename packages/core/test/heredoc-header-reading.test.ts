import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

// The rules that read the commands of a RUN.
const RUN_RULES = new Set([
  "docker-doctor/avoid-dev-dependencies",
  "docker-doctor/avoid-run-cd",
  "docker-doctor/clean-package-cache",
  "docker-doctor/combine-apt-update-install",
  "docker-doctor/use-pipefail",
]);

const BODY = ["apt-get update && apt-get install -y curl", "cd /srv", "npm ci"];

const rulesOfLines = (lines: string[]): string[] =>
  [
    ...new Set(
      runDockerfileRules(
        parseDockerfile(["FROM node:22", ...lines, "USER app"].join("\n")),
        "Dockerfile",
        []
      )
        .map(({ rule }) => rule.replace("docker-doctor/", ""))
        .filter((rule) => RUN_RULES.has(`docker-doctor/${rule}`))
    ),
  ].toSorted();

const rulesOf = (run: string): string[] =>
  rulesOfLines([`RUN ${run}`, ...BODY, "EOF"]);

const SCRIPT = [
  "avoid-dev-dependencies",
  "avoid-run-cd",
  "clean-package-cache",
];

describe("a heredoc on stdin", () => {
  test.each([
    "<<EOF",
    "<<EOF sh",
    "bash <<EOF",
    "<<EOF env sh",
    "<<EOF exec sh",
    "<<EOF busybox sh",
    "<<EOF timeout 5 sh",
    "<<EOF sh -s",
    "<<EOF sh -s -- -c",
    "sh -s -- -c <<EOF",
    "<<EOF sh -s arg -c",
    "<<EOF bash -euo pipefail",
    "<<EOF sh -o pipefail",
    "bash -euo pipefail <<EOF",
    // su starts the user's shell, which reads the body on stdin.
    "<<EOF su app",
    "<<EOF su - app",
    "<<EOF su -s /bin/sh app",
    // Not scripts, but read as such on main too.
    "<<EOF xargs sh",
    "<<EOF command -v sh",
  ])("is a script after RUN %s", (run) => {
    expect(rulesOf(run)).toEqual(SCRIPT);
  });

  test.each([
    "<<EOF su -c 'cat' app",
    "<<EOF su -lc 'cat' app",
    "<<EOF su --command=cat app",
    "<<EOF su --command cat app",
    "<<EOF su app -c 'cat'",
    // As on main: the command before the opener is no shell.
    "su app <<EOF",
    "<<EOF sh -ce 'cat'",
    "sh -ce 'cat' <<EOF",
    "<<EOF bash -ceu 'cat'",
    "<<EOF sh -c 'cat > f'",
    "sh -c 'cat > f' <<EOF",
    "<<EOF ; echo hi",
    "<<EOF && echo hi",
    "<<EOF > /var/log/notes",
    "cat <<EOF > f",
    "<<EOF cat > f",
    "<<EOF tee f",
    "<<EOF python3",
    "<<EOF grep x",
    "<<EOF node",
    "<<EOF psql",
    "<<EOF xargs echo",
  ])("is data after RUN %s", (run) => {
    expect(rulesOf(run)).toEqual([]);
  });

  // The pipe in the header is still read.
  test.each(["<<EOF | sh", "<<EOF | cat > f"])(
    "is data after RUN %s, the stdin of an empty command",
    (run) => {
      expect(rulesOf(run)).toEqual(["use-pipefail"]);
    }
  );
});

describe("two heredocs in one RUN", () => {
  test.each([
    "bash <<ONE && bash <<TWO",
    "bash <<ONE ; <<TWO sh",
    "3<<ONE sh /dev/fd/3 && sh <<TWO",
  ])("RUN %s runs both", (run) => {
    const first = [...BODY, "ONE", "true", "TWO"];
    const second = ["true", "ONE", ...BODY, "TWO"];

    expect(rulesOfLines([`RUN ${run}`, ...first])).toEqual(SCRIPT);
    expect(rulesOfLines([`RUN ${run}`, ...second])).toEqual(SCRIPT);
  });

  test("a file beside a script stays data", () => {
    expect(
      rulesOfLines([
        "RUN cat <<ONE > /x.sh && sh <<TWO",
        ...BODY,
        "ONE",
        "true",
        "TWO",
      ])
    ).toEqual([]);
  });
});

describe("a RUN that is one heredoc word", () => {
  test.each(["EOF)", "EOF;true", "A&B", "EOF|cat", "EOF>f"])(
    "runs the body that ends at %s",
    (delimiter) => {
      expect(rulesOfLines([`RUN <<${delimiter}`, ...BODY, delimiter])).toEqual(
        SCRIPT
      );
      expect(
        rulesOfLines([
          `RUN --network=default 3<<-${delimiter}`,
          ...BODY,
          `\t${delimiter}`,
        ])
      ).toEqual(SCRIPT);
    }
  );

  test.each([
    ["<<EOF; true", "EOF;"],
    ["<<EOF) true", "EOF)"],
    [`\${V:-a <<EOF}`, "EOF}"],
  ])("is not RUN %s, so its body is data", (run, delimiter) => {
    expect(rulesOfLines([`RUN ${run}`, ...BODY, delimiter])).toEqual([]);
  });
});

describe("an opener with its delimiter in quotes", () => {
  test("keeps every blank around a line break in the delimiter", () => {
    expect(
      rulesOfLines([
        "RUN cat <<'a \\",
        "  b' >/x && bash <<EOF",
        "text",
        "a   b",
        ...BODY,
        "EOF",
      ])
    ).toEqual(SCRIPT);
  });

  test("holds an operator that ends no redirection", () => {
    expect(rulesOfLines(["RUN <<'a;b' bash", ...BODY, "a;b"])).toEqual(SCRIPT);
  });
});

describe("an opener with a line break in or before it", () => {
  test.each(["\\\n<<EOF", "<\\\n<EOF", "<<\\\nEOF", "<<E\\\nOF"])(
    "RUN %j has its body below the whole opener",
    (run) => {
      expect(rulesOf(run)).toEqual(SCRIPT);
      expect(
        rulesOfLines([`RUN ${run}`, "#!/usr/bin/env python3", ...BODY, "EOF"])
      ).toEqual([]);
    }
  );
});

describe("a heredoc on a descriptor", () => {
  test.each([
    "3<<EOF sh /dev/fd/3",
    "3<<EOF bash -euo pipefail /dev/fd/3",
    "3<<EOF sh -o pipefail /dev/fd/3",
    "echo /dev/fd/3 && 3<<EOF sh /dev/fd/3",
    "echo a && 3<<EOF sh /dev/fd/3",
  ])("is a script after RUN %s", (run) => {
    expect(rulesOf(run)).toEqual(SCRIPT);
  });

  // A redirection reaches only the simple command it stands in.
  test.each([
    "3<<EOF sh",
    "3<<EOF sh -c /dev/fd/3",
    "3<<EOF cat /dev/fd/3",
    "3<<EOF sh /dev/fd/4 && sh /dev/fd/3",
    "sh /dev/fd/3 && 3<<EOF sh /dev/fd/4",
    // With -s the shell reads stdin and /dev/fd/3 is only $1.
    "3<<EOF sh -s /dev/fd/3",
    "3<<EOF bash -s /dev/fd/3",
    "3<<EOF sh -es /dev/fd/3",
  ])("is data after RUN %s", (run) => {
    expect(rulesOf(run)).toEqual([]);
  });

  // The shell applies redirections left to right, so fd 3 holds SECOND.
  test("of two on one descriptor, the shell reads the last", () => {
    expect(
      rulesOfLines([
        "RUN 3<<FIRST 3<<SECOND sh /dev/fd/3",
        ...BODY,
        "FIRST",
        "true",
        "SECOND",
      ])
    ).toEqual([]);

    expect(
      rulesOfLines([
        "RUN 3<<FIRST 3<<SECOND sh /dev/fd/3",
        "true",
        "FIRST",
        ...BODY,
        "SECOND",
      ])
    ).toEqual(SCRIPT);
  });
});

describe("a heredoc read by su", () => {
  test.each([
    // Words after `--` go to the user's shell.
    "su app -- -s -- -c",
    "su - app -- -s -- -c",
    "su - app -- -s arg -c",
    "su -s /bin/sh app -- -s -- -c",
    "su -s /bin/bash app",
    "su --shell=/bin/ash app",
    // The value of -w or -g is no option.
    "su -w foo-c app",
    "su -g custom app",
    "su -l app",
    "su -",
    "su",
    "/bin/su app",
    "sudo su",
    "sudo su -",
    "su --login app",
    "su -m app",
    "su -p app",
    "su -P app",
    "su --preserve-environment app",
    "su -- app",
    "su app && echo -c",
    "su --whitelist-environment=FOO app",
    "sudo -u root su app",
    "env su app",
    "exec su app",
    "su -s /bin/sh app -C",
    "su -s /bin/sh app -o noclobber",
  ])("is a script after RUN <<EOF %s", (run) => {
    expect(rulesOf(`<<EOF ${run}`)).toEqual(SCRIPT);
  });

  test.each([
    // A command attached to -c.
    "su -c'cat > /tmp/x' app",
    'su -c"cat > /tmp/x" app',
    "su -c/bin/cat app",
    "su -lc'cat > /tmp/x' app",
    // -s or --shell names a program that is no shell.
    "su -s /bin/cat app",
    "su --shell=/bin/cat app",
    "su --shell /bin/cat app",
    "su -s/bin/cat app",
    "su -s /usr/bin/python3 app",
    "su app -- -c 'cat'",
    "su --session-command=cat app",
    "su --session-command cat app",
    "su -lc cat app",
    "su -s /bin/sh -c 'cat' app",
    "su --login -c 'cat' app",
    "sum",
    "sudo",
    "subversion",
    "issue",
    "cat -- su",
  ])("is data after RUN <<EOF %s", (run) => {
    expect(rulesOf(`<<EOF ${run}`)).toEqual([]);
  });
});

describe("a `--` after the opener", () => {
  // It ends the launcher's options, and the shell after it reads the body.
  test.each([
    "<<EOF env -- sh",
    "<<EOF nice -- sh",
    "<<EOF exec -- sh",
    "<<EOF sudo -- sh",
    "<<EOF timeout -- 5 sh",
  ])("is a script after RUN %s", (run) => {
    expect(rulesOf(run)).toEqual(SCRIPT);
  });

  // After cat, `sh` and `su` are file names.
  test.each(["<<EOF cat -- sh", "<<EOF cat -- su"])(
    "is data after RUN %s",
    (run) => {
      expect(rulesOf(run)).toEqual([]);
    }
  );
});
