import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const rulesOf = (...instructions: string[]): string[] =>
  runDockerfileRules(
    parseDockerfile(
      ["FROM node:22.11.0-slim", "WORKDIR /app", ...instructions, ""].join("\n")
    ),
    "Dockerfile",
    []
  ).map(({ rule }) => rule.replace("docker-doctor/", ""));

// Each takes the place of COMMAND in turn, but not that of $BASH_COMMAND.
const RULES = [
  ["order-layers", "npm install"],
  ["order-layers", "pip install flask"],
  ["use-multi-stage", "npm run build"],
  ["use-multi-stage", "cargo build"],
];

const PLACEHOLDER_RE = /(?<!_)COMMAND/gu;

const casesOf = (scripts: string[]) =>
  RULES.flatMap(([rule, command]) =>
    scripts.map((script) => [rule, script.replaceAll(PLACEHOLDER_RE, command)])
  );

const PRINTING = [
  'echo "Run COMMAND first"',
  "echo COMMAND",
  'echo -v "COMMAND"',
  "echo 'printf -v run COMMAND'",
  'printf "COMMAND in /app\\n"',
  'printf -- "--- COMMAND ---\\n"',
  "printf '\\nCOMMAND\\n'",
  'printf "%s\\n" "COMMAND"',
  "printf %s COMMAND",
  'echo "First x; then COMMAND && start (once), or a | b > c"',
  "echo '==> COMMAND <package>; (see README)'",
  `echo 'Run "COMMAND" first'`,
  String.raw`echo "Run \"COMMAND\" in /app first\n"`,
  "echo COMMAND >> /dev/stderr",
  'echo "items[0]=COMMAND"',
  "printf 'COMMAND\\n'",
  "true && echo 'COMMAND'",
  "false || echo 'COMMAND failed' >&2",
  "true; echo 'COMMAND' \\\n  > /dev/stderr",
  '--mount=type=cache,target=/x echo "Run COMMAND first"',
  '[ -d x ] || echo "Run COMMAND first" >&2; exit 1',
  "[[ -n x ]] && echo 'Run COMMAND first';",
  "test -f x && exit 0; echo 'Run COMMAND first' && exit 1",
  '["echo", "COMMAND"]',
  '--mount=type=cache,target=/x ["printf", "COMMAND"]',
  "env echo COMMAND",
  'env -S "echo COMMAND"',
  'sudo echo "Run COMMAND first"',
  'sh -c "echo COMMAND"',
  "bash -lc 'echo \"Run COMMAND first\"; exit 1'",
  'su app -c "echo COMMAND" && true',
  '["sh", "-c", "echo COMMAND"]',
  '["env", "echo", "COMMAND"]',
];

describe("a command that a RUN only prints", () => {
  test.each(casesOf(PRINTING))("gives no %s finding: %s", (rule, script) => {
    expect(rulesOf("COPY . .", `RUN ${script}`)).not.toContain(rule);
  });

  test("does not count as the install that a later one builds on", () => {
    const install = "RUN pip install .";

    const printed = rulesOf(
      'RUN echo "pip install flask"',
      "COPY . .",
      install
    );

    const run = rulesOf("RUN pip install flask", "COPY . .", install);

    expect(printed).toContain("order-layers");
    expect(run).not.toContain("order-layers");
  });
});

describe("a command that runs beside or inside an echo", () => {
  test.each(
    casesOf([
      "echo start && COMMAND",
      "COMMAND && echo done",
      'echo "$(COMMAND)"',
      "echo `COMMAND`",
      "echo 'COMMAND' | sh",
      "{ echo 'COMMAND'; } | sh",
      "(echo 'COMMAND'; echo 'exit') | sh",
      "echo 'COMMAND' > /tmp/i.sh; sh /tmp/i.sh",
      "echo 'COMMAND' >> r.sh && chmod +x r.sh && ./r.sh",
      "echo 'COMMAND' > /dev/shm/i.sh; sh /dev/shm/i.sh",
      "echo x > >(COMMAND)",
      "echo <(COMMAND)",
      "echo start & COMMAND",
      "echo start &\\\n  COMMAND",
      "echo it\\'s ready && COMMAND",
      'echo \\" && COMMAND',
      "echo don\\'t panic && COMMAND && echo that\\'s it",
      "echo $'it\\'s' && COMMAND",
      "echo Don't stop && COMMAND",
      "echo Don't stop && COMMAND && echo it's done",
      "echo-server COMMAND",
      "echo () { COMMAND; }; echo ready",
      "printf  () { COMMAND; } && printf ready",
      'case "$1" in dev) true;; echo ) COMMAND;; esac',
      'printf -v run "COMMAND"; $run',
      'printf -vrun "COMMAND"; $run',
      `printf '-v' run "COMMAND"; $run`,
      "true; printf -v run 'COMMAND'; echo ready; $run",
      `unset run; echo \${run:=COMMAND}; $run`,
      `echo "\${run=COMMAND}"; $run`,
      `name=run; echo \${!name:=COMMAND}; $run`,
      `echo \${runs[0]:=COMMAND}; \${runs[0]}`,
      `i=0; echo \${runs[$i]:=COMMAND}; \${runs[0]}`,
      'sh -c "COMMAND"',
      'sh -c "echo start; COMMAND"',
      'sh -c "echo COMMAND" | sh',
      "sh -c 'echo COMMAND | sh'",
      'sh -c "echo COMMAND" > /i.sh',
      'env -S "echo start" && COMMAND',
      'command printf -v run "COMMAND"; $run',
      `RUN="COMMAND" sh -c 'eval "$RUN"'`,
      `sh -c 'eval "$0"' "COMMAND"`,
      `sh -c 'eval "$0"' "$(COMMAND)"`,
      '["sh", "-c", "COMMAND"]',
      '["sh", "-c", "echo start; COMMAND"]',
      'echo () { "$@"; }; echo COMMAND',
      'printf() { "$@"; }; printf COMMAND',
      'function echo { "$@"; }; echo COMMAND',
      `echo "it's \${run:=COMMAND}"; $run`,
      `echo 'a' "\${run:=COMMAND}" 'b'; $run`,
      `echo "\${name:-\${run:=COMMAND}}"; $run`,
      `echo \${run::=COMMAND}; \${=run}`,
      `echo "\${run%'"'} $(COMMAND) \${run%'"'}"`,
      `echo "\${run:-"'$(COMMAND)'"}"`,
      `echo "\${run:$(COMMAND):7}"`,
      `echo "\${runs[$(COMMAND)]}"`,
      `echo "\${run:\${size:=COMMAND}}"; $size`,
      "eval 'echo() { \"$@\"; }'; echo COMMAND",
      "alias echo=''; eval 'echo COMMAND'",
      "trap '$BASH_COMMAND' DEBUG; echo COMMAND",
      'echo "COMMAND"; $_',
      'echo "COMMAND"; [ "$_" ]',
      `echo "COMMAND"; [ "\${_:-x}" ]`,
      'echo "$BASH_COMMAND COMMAND"',
      'echo "$ZSH_EXECUTION_STRING COMMAND"',
      'set a; echo "COMMAND"',
      'set -- a; echo "COMMAND"',
      'set -A a b; echo "COMMAND"',
      'set $ ; echo "a[$1(COMMAND)]"; [[ $_ -eq 1 ]]',
      'set $ ; echo "$1(COMMAND)"; for PS4 in "$_"; do set -x; true; done',
      'set $ ; printf %n "a[$1(COMMAND)]"',
      'for x in $ ; do echo "a[$x(COMMAND)]"; test -v "$_"; done',
      'for x in $ ; do printf %s%n hi "a[$x(COMMAND)]"; done',
      '[[ "IFS=5" -eq 5 ]]; echo $BASH_COMMAND $5; echo "a[$_(COMMAND)]"; [[ $_ -eq 1 ]]',
      'printf %n "a[$WORDCHARS[15](COMMAND)]"',
      'echo "$path[path[$WORDCHARS[15](COMMAND)]]"',
      'echo "$?[path[$WORDCHARS[15](COMMAND)]]"',
      '[[ $WORDCHARS =~ "#(.)%" ]] && printf %n "a[$match(COMMAND)]"',
      '[[ $WORDCHARS =~ "[^ -#%-~]" ]] && printf %n "a[$MATCH(COMMAND)]"',
      'printf %n "a[$WORDCHARS:t:s/&;!#//:s/%^(){}<>//(COMMAND)]"',
      'printf %d "path[$WORDCHARS:t:s/&;!#//:s/%^(){}<>//(COMMAND)]"',
      'echo "$#path[path[$WORDCHARS:t:s/&;!#//:s/%^(){}<>//(COMMAND)]]"',
      'echo "path[$WORDCHARS:t:s/&;!#//:s/%^(){}<>//(COMMAND)]"; echo "$#path[_]"',
      'echo "path[$WORDCHARS:t:s/&;!#//:s/%^(){}<>//(COMMAND)]"; [[ _ -eq 1 ]]',
      `printf %n "a[$?:s/0/\t/:q:s/'\\\\t'//(COMMAND)]"`,
      `printf %d "path[$#:s/0/\t/:q:s/'\\\\t'//(COMMAND)]"`,
      `echo "path[$?:s/0/\t/:q:s/'\\\\t'//(COMMAND)]"; [[ _ -eq 1 ]]`,
      `printf %n "a[$*:P:h:h:s/\\//\t/:q:s/'\\\\t'//(COMMAND)]"`,
      `printf %n "a[$X\u00E9:P:h:h:s/\\//\t/:q:s/'\\\\t'//(COMMAND)]"`,
      `echo 'runs[$(COMMAND)]'; [[ _ -eq 1 ]]`,
      `echo 'runs[$(COMMAND)]'; echo \${run:_:1}`,
      'option=-v; printf $option run "COMMAND"; $run',
      'printf ""-v run "COMMAND"; $run',
      "printf -v PS4 '\\044(COMMAND)'; set -x; true",
      "printf -v run 'a[\\044(COMMAND)]'; [[ $run -eq 1 ]]",
      "printf -v 'functions[echo]' '\\042\\044@\\042'; echo COMMAND",
      "for o in -v; do printf $o PS4 '\\044(COMMAND)'; set -x; true; done",
      `for o in -v; do printf "\${o}PS4[ 0 ]" '\\044(COMMAND)'; set -x; true; done`,
      "printf >&2 -v PS4 '\\044(COMMAND)'; set -x; true",
      "printf 2>/dev/null -v PS4 '\\044(COMMAND)'; set -x; true",
      String.raw`echo "cost \$$(COMMAND)"`,
      `echo "\\$\${run:=COMMAND}"; $run`,
      "echo start &>/dev/null COMMAND",
      "echo 'COMMAND' >>&1; sh ./1",
      String.raw`echo "C:\app\"; COMMAND`,
      String.raw`echo "C:\app\"; COMMAND; echo \"C:\lib"`,
      String.raw`echo 'a\'"' ; COMMAND ; echo "x"`,
      'echo "a\u201D; COMMAND; echo \u201Cb"',
      "echo rock 'n roll & COMMAND & echo rock 'n roll",
      String.raw`echo 'a\& COMMAND'`,
      String.raw`echo 'a\| COMMAND'`,
      "enable -n echo; hash -p /usr/bin/env echo; echo COMMAND",
      "disable echo; hash echo=/usr/bin/env; echo COMMAND",
      `functions[echo]='"$@"'; echo COMMAND`,
      "Set-Alias echo Invoke-Expression; echo 'COMMAND'",
      "set -o history; echo COMMAND; fc -s echo=",
      'echo "COMMAND"; npm exec -c "$_"',
      "printf %d 'psvar[$(COMMAND)]'",
      `echo "COMMAND ${"x".repeat(10_000)}"`,
      "echo =(COMMAND)",
      "echo (COMMAND)",
      'echo "BASH_CMDS[<(COMMAND)]"; [[ _ -eq 1 ]]',
      "printf 'BASH_ALIASES[>(COMMAND)]' && [[ _ -gt 0 ]]",
      'echo "& COMMAND" && echo "x%CMDCMDLINE%"',
      'echo "a%CMDCMDLINE:~12,1%& COMMAND"',
      "{ echo start } always { COMMAND }",
      `echo \${ CI=1 COMMAND; }`,
      `echo \${| COMMAND; }`,
      'if test -d x; then (echo "installed") else COMMAND; fi',
      "if (echo start) then COMMAND; fi",
      "if (echo start) >/dev/null then COMMAND; fi",
      "if (echo start) COMMAND",
      "if false; then (echo start) elif COMMAND; then true; fi",
      "<<EOF\ntrue; echo start\nCOMMAND\nEOF",
      "<<EOF\necho start\nCOMMAND\nEOF",
    ])
  )("gives a %s finding: %s", (rule, script) => {
    expect(rulesOf("COPY . .", `RUN ${script}`)).toContain(rule);
  });
});

test.each(
  casesOf([
    "(echo 'COMMAND')",
    "{ echo 'COMMAND'; }",
    "! echo 'COMMAND'",
    "test -d x || (echo 'Run COMMAND first' && exit 1)",
    "test -d x || { echo 'Run COMMAND first'; exit 1; }",
    "if true; then echo 'COMMAND'; fi",
    "set -e; echo 'COMMAND'",
  ])
)(
  "a printed command counts beside more than tests and `exit`: %s, %s",
  (rule, script) => {
    expect(rulesOf("COPY . .", `RUN ${script}`)).toContain(rule);
  }
);

// A `$` in a flag of the RUN is none of its script, and an exec form has no shell.
const SHELL_FORMS = PRINTING.filter((script) => !/^--|^\["|\n/u.test(script));

test.each(["$", "`", "%NAME%", "<(", ">(", "=("])(
  "a printed command counts when its RUN has a %s anywhere",
  (mark) => {
    const scripts = SHELL_FORMS.flatMap((form) => {
      const script = form.replaceAll(PLACEHOLDER_RE, "npm install");

      return Array.from(
        { length: script.length + 1 },
        (_item, at) => script.slice(0, at) + mark + script.slice(at)
      );
    });

    expect(
      scripts.filter(
        (script) =>
          script.includes("npm install") &&
          !rulesOf("COPY . .", `RUN ${script}`).includes("order-layers")
      )
    ).toEqual([]);
  }
);

const PRINTED = [
  "npm install",
  "'npm install'",
  '"npm install"',
  '"$(npm install)"',
  "`npm install`",
  "start",
  "it\\'s",
  "don\\'t",
  `"it's"`,
  '\\"',
  `'a "'`,
  '"a; echo b"',
  "''",
  `"\${name%'"'} $(npm install) \${name%'"'}"`,
  `"\${name:-"'$(npm install)'"}"`,
  `"\${name:-npm install}"`,
  String.raw`"\$$(npm install)"`,
  String.raw`"say \"npm install\""`,
];

const JOINTS = [" && ", " && ", "; ", " || ", " & ", " | ", " &>/dev/null "];

const createBelow = (seed: number): ((limit: number) => number) => {
  let state = seed;

  return (limit) => {
    state = (state * 48_271) % 2_147_483_647;

    return state % limit;
  };
};

// Scripts of up to four commands, some of them in a group.
const randomScripts = (count: number): string[] => {
  const below = createBelow(20_261_223);

  const command = (): string => {
    const texts = Array.from(
      { length: 1 + below(3) },
      () => PRINTED[below(PRINTED.length)]
    );

    const forms = [
      "npm install",
      "true",
      `echo ${texts.join(" ")}`,
      `echo ${texts.join(" ")} >&2`,
      `printf ${texts.join(" ")}`,
      `{ echo ${texts.join(" ")}; }`,
      `(echo ${texts.join(" ")}; true)`,
    ];

    return forms[below(forms.length)] ?? "";
  };

  return Array.from({ length: count }, () => {
    let script = command();

    for (let more = below(4); more > 0; more -= 1) {
      script += `${JOINTS[below(JOINTS.length)]}${command()}`;
    }

    return script;
  });
};

// A keyword can follow each of them.
const PARTS = [
  "npm install",
  "true",
  "echo start",
  "echo 'npm install'",
].flatMap((command) => [`${command};`, `(${command})`, `{ ${command}; }`]);

const IFS = PARTS.flatMap((condition) =>
  PARTS.flatMap((body) =>
    ["", ...PARTS.map((other) => `else ${other} `)].map(
      (rest) => `if ${condition} then ${body} ${rest}fi`
    )
  )
);

// `sh` runs each script with an `npm` that writes the script's index.
const indexesThatInstall = (scripts: string[]): number[] => {
  const { stdout } = Bun.spawnSync([
    "sh",
    "-c",
    'exec 3>&1 >/dev/null 2>&1; npm() { echo "$index" >&3; }; index=0; for script; do ( eval "$script"; wait ); index=$((index + 1)); done',
    "sh",
    ...scripts,
  ]);

  return [...new Set(stdout.toString().split("\n").filter(Boolean))].map(
    Number
  );
};

const TIMEOUT_MS = 60_000;

test.each([
  ["a list of commands", randomScripts(600)],
  ["an if", IFS],
])(
  "each RUN that a shell installs in is reported: %s",
  (_kind, scripts) => {
    const installing = indexesThatInstall(scripts).map(
      (index) => scripts[index]
    );

    expect(installing.length).toBeGreaterThan(200);
    expect(
      installing.filter(
        (script) =>
          !rulesOf("COPY . .", `RUN ${script}`).includes("order-layers")
      )
    ).toEqual([]);
  },
  TIMEOUT_MS
);

const cpuMilliseconds = (work: () => void): number => {
  const before = process.cpuUsage();

  work();

  const { system, user } = process.cpuUsage(before);

  return (system + user) / 1000;
};

const MANY_VARIABLES =
  'echo "node=$NODE_VERSION npm=$NPM_VERSION yarn=$YARN_VERSION arch=$TARGETARCH commit=$GIT_COMMIT branch=$GIT_BRANCH env=$NODE_ENV port=$PORT built $(date)" > /build-info';

const UNITS = [
  "$ab",
  "$a_b ",
  `\${ab}`,
  `\${ab:-c d}`,
  "$$",
  "$_",
  "ab",
  " ",
  "\\n",
  '\\"',
  "\\'",
  "'",
  '"',
  "'\"'",
  "; ",
  " && echo ",
  "(",
  ")",
  " >&2",
  "if ",
];

const ENDS = ["", '"', "'", "`", '$(date)"', "$(date)'", "&", "\\"];

// One or two pieces, forty times in a row. A pattern that can read them in two
// ways doubles its time with each.
const repeatedPieces = (count: number): string[] => {
  const below = createBelow(20_261_224);
  const pick = (texts: string[]): string => texts[below(texts.length)] ?? "";

  return Array.from({ length: count }, () => {
    const unit = `${pick(UNITS)}${pick(["", ...UNITS])}`;

    return `echo ${pick(["", '"', "'"])}${unit.repeat(40)}${pick(ENDS)}`;
  });
};

test(
  "a RUN with many variables, quotes or marks is read at once",
  () => {
    const slow = [MANY_VARIABLES, ...repeatedPieces(3000)].find(
      (script) =>
        cpuMilliseconds(() => {
          rulesOf("COPY . .", `RUN ${script}`);
        }) > 1000
    );

    expect(slow).toBeUndefined();
  },
  TIMEOUT_MS
);
