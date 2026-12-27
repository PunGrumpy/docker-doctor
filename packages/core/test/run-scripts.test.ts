import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import {
  avoidRunCd,
  useExecForm,
  usePipefail,
  useraddNoLogInit,
} from "../src/rules/best-practices";
import type { DockerfileRule } from "../src/types/index";
import { leastCpuMilliseconds, unread } from "./cpu-time";
import { createRandom } from "./random";

const findings = (rule: DockerfileRule, ...lines: string[]): number =>
  rule.check(
    parseDockerfile(["FROM debian:12.5-slim", ...lines, ""].join("\n")),
    "Dockerfile"
  ).length;

const BASH = 'SHELL ["/bin/bash", "-c"]';

const pipeFindings = (run: string): number =>
  findings(usePipefail, BASH, `RUN ${run}`);

const WITHOUT_PIPE = [
  '["grep", "-E", "a|b", "/etc/os-release"]',
  `["/bin/bash", "-c", "grep -E 'a|b' /etc/os-release"]`,
  '--mount=type=cache,target=/x ["grep", "-E", "a|b", "f"]',
  '["powershell", "-Command", "Get-ChildItem | Out-Null"]',
  "case $x in a | b) c ;; d | e) f ;; esac",
  'case $x in "a"|"b") c ;; esac',
  "case $x in (a | 'b c') d ;; esac",
  "case $x in a) b ;;& c | d) e ;& f | g) h ;; esac",
  'ID="$(grep -E "a|b" file)" && echo "$ID"',
  `echo "\${x:-"a | b"}"`,
  "echo ok >| /app/stamp",
  "echo ok 2>| /app/stamp",
  "[[ $x =~ ^(a|b)$ ]] && touch /ok",
  "[[ a == b || $x =~ (a|b) ]]",
  "shopt -s extglob && ls /etc/@(a|b)* && rm !(a|b)",
  "names=(a 'b|c' d) && ls",
  "touch /ok # use a | b later",
  "(( x = 1 | 2 )); y=$(( 1 | (2 | 3) ))",
  "echo $'it\\'s a | b'",
  "bash -c \"grep 'a|b' file\"",
];

const WITH_PIPE = [
  "a | b",
  "a |& b",
  'V="$(curl x | head -n1)"',
  'echo "is $(a | b) and `c`"',
  'echo "is `a | b`"',
  `echo "\${x:-$(a | b)}"`,
  'bash -c "curl x | sh"',
  "/bin/sh -ec 'curl x | sh'",
  "sudo -E bash -c 'curl x | sh'",
  'su app -c "curl x | sh"',
  "su -s /bin/sh --command='curl x | sh' app",
  `sh -c "bash -c 'curl x | sh'"`,
  '["sh", "-c", "curl x | sh"]',
  '--mount=type=cache,target=/x ["sh", "-c", "curl x | sh"]',
  "((a | b); c)",
  "diff <(a | b) c",
  "case $(a | b) in c) d ;; esac",
  "case $x in a) b ;; esac | c",
  "ls case x in a | b",
  "a() { b; }; a | c",
  "{ a; } | b",
  "[[ -n $x ]] && a | b",
  "ls a#b | c",
];

describe("use-pipefail reads a RUN as a shell does", () => {
  test.each([
    [`echo "$SUM  app.tgz" | sha256sum -c -`, 0],
    [String.raw`printf '%s\n' a b | tee /etc/a`, 0],
    ["/bin/echo a | tee b", 0],
    ['V="$(echo "$src" | tr -d 3)" && ls', 0],
    [`echo "$(curl x)" | sh`, 0],
    ["echo a | curl x | sh", 1],
    ["(curl x; echo a) | sh", 1],
    ["{ echo a; echo b; } | tee c", 0],
    ["sh -c 'echo a' | sh", 1],
    ["echo a && curl x | sh", 1],
  ])("a pipe behind an echo loses nothing: %s", (run, count) => {
    expect(pipeFindings(run)).toBe(count);
  });

  test.each(WITHOUT_PIPE)("no pipe in: %s", (run) => {
    expect(pipeFindings(run)).toBe(0);
  });

  test.each(WITH_PIPE)("a pipe in: %s", (run) => {
    expect(pipeFindings(run)).toBe(1);
  });

  // The script around a command leaves the verdict on it as it is.
  test("a script around another one changes nothing", () => {
    const random = createRandom(20_261_225);

    const pick = (texts: string[]): string =>
      texts[Math.floor(random() * texts.length)] ?? "";

    const AROUND = [
      'V="$(SCRIPT\n)"',
      "(SCRIPT\n)",
      "{ SCRIPT\n}",
      "if true; then SCRIPT\nfi",
      'case "$v" in a | "b c") SCRIPT\n;; (d|e) true ;; esac',
      "for f in 'a|b' c; do SCRIPT\ndone",
      'echo "a | b"; SCRIPT\necho "c | d"',
      "[[ $v =~ (a|b) ]] && SCRIPT\necho $((1 | 2))",
      "f() { SCRIPT\n}",
    ];

    const wrong = Array.from({ length: 2000 }, () => {
      const hasPipe = random() < 0.5;

      const forms = (hasPipe ? WITH_PIPE : WITHOUT_PIPE).filter(
        (form) => !/^(?:\[|--)/u.test(form) || form.startsWith("[[")
      );

      let script = pick(forms);

      for (let depth = Math.floor(random() * 4); depth > 0; depth -= 1) {
        script = pick(AROUND).split("SCRIPT").join(script);
      }

      return { hasPipe, script: `<<END\n${script}\nEND` };
    }).filter(
      ({ hasPipe, script }) => pipeFindings(script) !== Number(hasPipe)
    );

    expect(wrong).toEqual([]);
  });

  test.each([
    ["set -o pipefail; a | b", 0],
    ["set -eo pipefail && (a | b)", 0],
    ['set -o pipefail && V="$(a | b)"', 0],
    ["shopt -so pipefail; a | b", 0],
    ["bash -o pipefail -c 'a | b'", 0],
    ["sh -c 'set -o pipefail; a | b'", 0],
    ["bash -eo pipefail <<EOF\na | b\nEOF", 0],
    ["if set -o | grep -q pipefail; then set -o pipefail; fi; a | b", 0],
    ["a | b && set -o pipefail", 1],
    ["bash -c 'a | b; set -o pipefail; c'", 1],
    ["bash -c 'a | b; echo use -o pipefail'", 1],
    ['["bash", "-c", "a | b && set -o pipefail"]', 1],
    ["su app -c 'a | b; set -o pipefail'", 1],
    ['["bash", "-o", "pipefail", "-c", "a | b"]', 0],
    ["(set -o pipefail; a); b | c", 1],
    ["set -o pipefail; bash -c 'a | b'", 1],
    ["bash -o pipefail -c 'a'; b | c", 1],
    ["echo 'set -o pipefail' >> /root/.bashrc && a | b", 1],
  ])("pipefail counts only for the pipes that it reaches: %s", (run, count) => {
    expect(pipeFindings(run)).toBe(count);
  });
});

const inScript = (...lines: string[]): string =>
  ["<<END", ...lines, "END"].join("\n");

test.each(["[[ -d /srv ]]", "[[\n-d /srv ]]", "if [[ -d /srv ]]\nthen :; fi"])(
  "the line behind %j starts a command of its own",
  (script) => {
    expect(
      findings(
        useraddNoLogInit,
        BASH,
        `RUN ${inScript(script, "useradd -u 123456 app")}`
      )
    ).toBe(1);
  }
);

describe("a heredoc inside of a script", () => {
  test.each(
    [
      ["cat > /x <<'IN'", "a | b", "IN"],
      ["cat <<-IN > /x", "\ta | b", "\tIN"],
      ['cat <<"A B" <<C', "a | b", "A B", "a | b", "C"],
      ["x=$(cat <<IN", "a | b", "IN", ")"],
      ["cat <<IN && ls", "don't", "a | b", "IN"],
      ["sudo tee /bin/sh <<IN", "a | b", "IN"],
      ["cat <<IN", "x \\", "IN", "a | b", "IN"],
      ["cat <<IN", "# x \\", "IN", "a | b", "IN"],
      ["ls # don't <<IN", "# it's a | b"],
      ["shopt -s extglob", "ls @(#'a|b'|c)"],
      ["a[1<<2]=3; cat <<IN", "a | b", "IN"],
      ["cat <<IN", "\\$(a | b)", "IN"],
      [`echo "\${x:-it's a | b}"`],
    ].map((lines) => [lines])
  )("is a text: %j", (lines) => {
    expect(pipeFindings(inScript(...lines))).toBe(0);
  });

  test.each(
    [
      ["cat > /x <<'IN'", "don't", "IN", "a | b"],
      ["cat <<IN", "\tIN", "IN", "a | b"],
      ["cat <<IN\r", "x\r", "IN\r", "a | b\r"],
      ["cat <<< IN", "a | b"],
      ["bash -e <<IN", "a | b", "IN"],
      ["sudo -u app sh <<IN", "a | b", "IN"],
      ["su app <<IN", "a | b", "IN"],
      ["cat | bash <<A", "a | b", "A"],
      ["cat <<'IN'", " \\_\\", "IN", "a | b"],
      ["cat <<IN", " \\\\", "IN", "a | b"],
      ["cat <<IN", "I\\", "N", "a | b", "IN"],
      ["cat <<-IN", "\\", "\tIN", "a | b", "IN"],
      ["cat <<IN", "x \\", "# don't", "IN", "a | b"],
      ["x=(", "a # don't", ")", "a | b 'c'"],
      ["x=(# don't", "a)", "a | b 'c'"],
      ["x=(a \\", "# don't", ")", "a | b 'c'"],
      ["x=(a\\\\ # don't", ")", "a | b 'c'"],
      ["x=(a#'b' c\\ #'d')", "a | b"],
      ["x=(\\", "# don't", "a)", "a | b 'c'"],
      [String.raw`x=($'it\'s' b)`, "a | b 'c'"],
      ["[[ -n a && # don't", "-n b ]]", "a | b 'c'"],
      ["cat <<IN", "a | b"],
      ["for ((i=1; i<9; i<<=1)); do ls; done", "a | b"],
      ["for ((i=1<<2; i<9; i++)); do ls; done", "a | b"],
      ["((i <<= 1))", "a | b"],
      ["((a | b)", "# (c", ")"],
      ["ls `# don't` && a | b", "ls 'c'"],
      ["ls `x # \\` y` | b"],
      ["cat <<IN > /x", "it's $(a | b)", "IN"],
      ["cat <<IN <<'OUT' > /x", '"`a | b`', "IN", "$(a | b)", "OUT"],
      ["a[1<<2]=3", "a | b"],
      [`echo "\${x:-it's ready}"`, "a | b", "echo 'c'"],
      [`echo "\${x:+\${y[0]?it's}}"`, "a | b # don't"],
      [`echo "\${x%'"'*}"`, "a | b"],
    ].map((lines) => [lines])
  )("hides nothing else: %j", (lines) => {
    expect(pipeFindings(inScript(...lines))).toBe(1);
  });

  test("hides nothing of the script that a shell reads behind another one", () => {
    expect(pipeFindings("cat <<A > /x && bash <<B\ntext\nA\na | b\nB")).toBe(1);
  });

  test.each([
    "cat <<A <<B\nx\n".repeat(20_000),
    `${"cat <<A\n".repeat(20_000)}x \\\nA\n`,
    Array.from({ length: 20_000 }, (_, at) => `cat <<A${at}\n`).join(""),
    `cat <<A\n${"\\".repeat(200_000)}\nA\n`,
    `cat <<A\n${"x\\\n".repeat(100_000)}\nA\n`,
    `cat <<-A\n${"\t\\\n".repeat(100_000)}A\n`,
    `cat <<${"x".repeat(100_000)}\n${"x\\\n".repeat(100_000)}\n${"x".repeat(100_000)}\n`,
  ])("is read in linear time", (run) => {
    const instructions = parseDockerfile(`RUN <<END\n${run}END\n`);

    expect(
      leastCpuMilliseconds(() => {
        usePipefail.check(unread(instructions), "Dockerfile");
      }, 1000)
    ).toBeLessThan(1000);
  });
});

test.each([
  ["CMD exec run --match 'a|b&c'", 0],
  ['CMD exec run "$(a | b)"', 0],
  ["CMD exec run >| /log", 0],
  ["CMD exec run | tee /log", 1],
  ["CMD agent & exec run", 1],
  ["CMD exec run & wait", 1],
])("use-exec-form knows when `exec` replaces the shell: %s", (line, count) => {
  expect(findings(useExecForm, line)).toBe(count);
});

const useradd = "useradd -u 1000000 app";

test.each([
  `bash -c "${useradd}"`,
  `sh -ec '${useradd}'`,
  `su -c '${useradd}'`,
  `["sh", "-c", "${useradd}"]`,
  `--mount=type=cache,target=/x ["useradd", "-u", "1000000", "app"]`,
  `case $x in a | b) ${useradd} ;; esac`,
  `id="$(${useradd})"`,
])("useradd-no-log-init finds the command in: %s", (run) => {
  expect(findings(useraddNoLogInit, `RUN ${run}`)).toBe(1);
});

test("avoid-run-cd reads the script of a `bash -c`", () => {
  expect(findings(avoidRunCd, 'RUN bash -c "cd /app && ./setup"')).toBe(1);
  expect(findings(avoidRunCd, "RUN bash -c \"echo 'cd /app'\"")).toBe(0);
});

test.each([
  'useradd app && su app -c "cd /src && make"',
  'dir=$(mktemp -d) && bash -c "cd $dir && make" && rm -r $dir',
])(
  "avoid-run-cd leaves the cd of one shell among other commands: %s",
  (run) => {
    expect(findings(avoidRunCd, `RUN ${run}`)).toBe(0);
  }
);

test.each(
  [
    "$(",
    "`",
    '`"',
    "((",
    "$((",
    `\${`,
    `\${x'`,
    "'\"",
    "a=(",
    "f()",
    "1>",
    "$'",
    "<(",
    "case x in ",
    "case x in a) ",
    "[[ ",
    "sh -c ",
    "# '",
    "@(a)",
    "a=(b)",
    "[[ (",
    "$'\\n'",
  ].map((unit) => [unit])
)("reads 200,000 characters of %s in linear time", (unit) => {
  const run = unit.repeat(Math.ceil(200_000 / unit.length));
  const instructions = parseDockerfile(`RUN ls ${run} esac`);

  expect(
    leastCpuMilliseconds(() => {
      usePipefail.check(unread(instructions), "Dockerfile");
    }, 1000)
  ).toBeLessThan(1000);
});
