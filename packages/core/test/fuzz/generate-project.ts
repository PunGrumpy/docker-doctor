import type { Random } from "./random";

/** The text of each file, by its path from the root of the scan. */
export type Project = Record<string, string>;

type Generate<T = string> = (random: Random) => T;

const list = (
  random: Random,
  most: number,
  item: (random: Random) => string
): string[] =>
  Array.from({ length: random.below(most + 1) }, () => item(random));

const DOCKERFILE_NAMES = ["base", "build", "app", "test"];

const BASES = [
  "scratch",
  "node:22",
  "node:22-slim",
  "python:3.12",
  "gcr.io/distroless/static:nonroot",
  `\${IMAGE}`,
  `\${BASE}`,
  "$TARGET",
];

const WINDOWS_BASES = [
  "mcr.microsoft.com/windows/servercore:ltsc2022",
  "mcr.microsoft.com/windows/nanoserver:1809",
  "mcr.microsoft.com/windows:1909",
  "mcr.microsoft.com/powershell:lts-nanoserver-1809",
  "mcr.microsoft.com/dotnet/framework/sdk:4.8",
  "golang:1.24-windowsservercore",
];

const PROGRAMS = [
  "make",
  "make build",
  "cmake .",
  "go build ./...",
  "npm ci",
  "npm run build",
  "pip install .",
  "pip install --no-deps .",
  "pip install -r requirements.txt",
  "pip3 install .",
  "pip3 install flask",
  "pip3 install --no-deps .",
  "pip3 install --no-deps /tmp/tool.whl",
  "pip3 install poetry",
  "apt-get install -y curl",
  "npm install",
  "cargo build --release",
];

const FOLDERS = [
  "",
  "",
  "",
  "/usr/bin/",
  "/usr/local/bin/",
  "/bin/",
  "/usr/local/sbin/",
  "/app/",
  "./",
  "/opt/tool/bin/",
];

const program: Generate = (random) =>
  random.pick(FOLDERS) + random.pick(PROGRAMS);

// A `#` in every place of a command, as a comment and as a part of a word, and as
// cmd and PowerShell read it.
const HASHES: readonly Generate[] = [
  (random) => `true # ${program(random)}`,
  (random) => `${program(random)} # a note`,
  (random) => `${program(random)} # don't && ${program(random)}`,
  (random) => `${program(random)} #a "note`,
  (random) => String.raw`sed -i /^\ #/d a && ${program(random)}`,
  (random) => String.raw`cat foo\ #tag && ${program(random)}`,
  (random) => `echo "$(grep -v " #" f)" && ${program(random)}`,
  (random) => String.raw`echo don\'t 'a # b' && ${program(random)}`,
  (random) => String.raw`printf %s $'it\'s # x' | cat && ${program(random)}`,
  (random) => `echo \${L:- #} | cat; ${program(random)}`,
  (random) => `echo \${#L} | cat; ${program(random)}`,
  (random) => `cat a#b; ${program(random)}`,
  (random) => `(cd x # up\\\n) ; ${program(random)}`,
  (random) => `sh -c "${program(random)} # note"`,
  (random) => `echo \`true # x\` | cat; ${program(random)}`,
  (random) => `a=(b # c) ; ${program(random)}`,
  (random) => `cat <#x ; ${program(random)}`,
  (random) => `true;# x ; ${program(random)}`,
  (random) => `echo #1 && ${program(random)}`,
  (random) => `<# locked #> ${program(random)}`,
  (random) => `echo x\u00A0#1 && ${program(random)}`,
  (random) => `a=(x \u00A0#1) ; ${program(random)}`,
];

const FLAGS = ["", "", "", "--mount=type=bind,from=build,target=/b "];

const run: Generate = (random) => {
  const command = random.chance(0.4)
    ? random.pick(HASHES)(random)
    : [program(random), ...list(random, 2, program)].join(" && ");

  return random.chance(0.1)
    ? `RUN <<EOF\n# a note\n${command.replace("\\\n", "")}\nEOF`
    : `RUN ${random.pick(FLAGS)}${command}`;
};

const SETTINGS = [
  "HEALTHCHECK CMD true",
  "HEALTHCHECK CMD true",
  'CMD ["/app"]',
  "CMD npm start",
  'ENTRYPOINT ["/app"]',
  "EXPOSE 80",
  "USER root",
  "USER app",
  "LABEL a=b",
  "ENV NODE_ENV=production",
  "ENV P=.",
  "COPY . .",
  "COPY . .",
  "COPY $P /a",
  "COPY tool /tool",
  "COPY --from=build /a /a",
  "COPY --from=base /a /a",
  "COPY --from=0 /a /a",
];

const SHELLS = [
  'SHELL ["cmd", "/S", "/C"]',
  String.raw`SHELL ["C:\\Windows\\System32\\CMD.exe", "/C"]`,
  'SHELL ["powershell", "-Command"]',
  'SHELL ["/usr/bin/pwsh", "-Command"]',
  'SHELL ["/bin/sh", "-c"]',
  'SHELL ["/bin/bash", "-o", "pipefail", "-c"]',
];

const setting: Generate = (random) =>
  random.pick(random.chance(0.12) ? SHELLS : SETTINGS);

const instruction: Generate = (random) => {
  const written = random.chance(0.45) ? run(random) : setting(random);

  return random.chance(0.1) && !written.includes("<<")
    ? `ONBUILD ${written}`
    : written;
};

const dockerfile: Generate = (random) => {
  const stages = Array.from({ length: 1 + random.below(4) }, () => {
    const images = random.chance(0.15) ? WINDOWS_BASES : BASES;
    const base = random.pick(random.chance(0.5) ? DOCKERFILE_NAMES : images);

    const name = random.chance(0.7)
      ? ` AS ${random.pick(DOCKERFILE_NAMES)}`
      : "";

    return [`FROM ${base}${name}`, ...list(random, 6, instruction)].join("\n");
  });

  const args = [
    random.chance(0.4) ? "ARG BASE=scratch\n" : "",
    random.chance(0.3) ? "ARG TARGET=build\n" : "",
  ];

  const content = `${args.join("")}${stages.join("\n")}\n`;

  return random.chance(0.05)
    ? `# escape=\`\n${content.replaceAll("\\\n", "`\n")}`
    : content;
};

// Each form in which Compose reads a variable. An `.env` file may set A and B.
const VARIABLE_FORMS: readonly ((value: string) => string)[] = [
  (value) => `\${A:-${value}}`,
  (value) => `\${B:-${value}}`,
  (value) => `\${A-${value}}`,
  (value) => `\${C:-${value}}`,
  (value) => `\${A:-\${B:-${value}}}`,
  (value) => `\${A:+${value}}`,
  (value) => `\${A:?${value}}`,
  (value) => `\${HOME:-${value}}`,
  (value) => `\${A}${value}`,
  (value) => `${value}$B`,
  () => `\${A}`,
];

const VARIABLE_CHANCE = 0.35;

const maybeVariable = (random: Random, value: string): string =>
  random.chance(VARIABLE_CHANCE) ? random.pick(VARIABLE_FORMS)(value) : value;

// `HOST:CONTAINER`, with a variable for a part, for the whole or for two parts.
const entryOf =
  (...parts: readonly (readonly string[])[]): Generate =>
  (random) => {
    const written = parts
      .map((part) => random.pick(part))
      .filter((part) => part !== "")
      .map((part) => maybeVariable(random, part));

    if (written.length > 2 && random.chance(0.3)) {
      const [first = "", second = "", ...rest] = written;

      return [maybeVariable(random, `${first}:${second}`), ...rest].join(":");
    }

    return maybeVariable(random, written.join(":"));
  };

const port = entryOf(
  ["", "127.0.0.1", "0.0.0.0", "[::1]"],
  ["8080", "11434", "80-90"],
  ["80", "11434"]
);

const volume = entryOf(
  [
    "/var/run/docker.sock",
    "/",
    "/etc",
    "/proc",
    "~",
    "./a",
    "data",
    "/tmp",
    String.raw`C:\x`,
  ],
  ["/one", "/two", "/var/run/docker.sock", String.raw`C:\app`],
  ["", "", "ro", "rw"]
);

const device = entryOf(
  ["/dev/sda", "/dev/kvm", "/dev/null", "/dev/mem"],
  ["/dev/one", "/dev/two"],
  ["", "", "rwm"]
);

const IMAGES = [
  "ollama/ollama:0.5.0",
  "acme/app:1",
  "nginx",
  `\${IMAGE:-nginx:latest}`,
];

const TARGETS = [...DOCKERFILE_NAMES, `\${TARGET}`, `\${A:-build}`, "missing"];
const FILES = ["Dockerfile", "web/Dockerfile", `\${FILE}`, "none/Dockerfile"];
const CONTEXTS = [".", "./web", `\${CONTEXT}`, "https://example.com/a.git"];

const VALUES_OF_BASE = ["node:22", "build", `\${B}`];

const build: Generate = (random) => {
  if (random.chance(0.3)) {
    return `build: ${random.pick(CONTEXTS)}`;
  }

  const fields = [
    `context: ${JSON.stringify(random.pick(CONTEXTS))}`,
    ...(random.chance(0.6)
      ? [`target: ${JSON.stringify(random.pick(TARGETS))}`]
      : []),
    ...(random.chance(0.4)
      ? [`dockerfile: ${JSON.stringify(random.pick(FILES))}`]
      : []),
    ...(random.chance(0.3)
      ? [`args: {BASE: ${JSON.stringify(random.pick(VALUES_OF_BASE))}}`]
      : []),
    ...(random.chance(0.1)
      ? [`dockerfile_inline: ${JSON.stringify(dockerfile(random))}`]
      : []),
  ];

  return `build: {${fields.join(", ")}}`;
};

const SERVICE_NAMES = ["web", "api", "job"];

const entries =
  (key: string, item: Generate): Generate =>
  (random) =>
    `${key}: ${JSON.stringify([item(random), ...list(random, 1, item)])}`;

const SERVICE_SETTINGS: readonly (readonly [key: string, Generate])[] = [
  ["build", build],
  ["ports", entries("ports", port)],
  ["volumes", entries("volumes", volume)],
  ["devices", entries("devices", device)],
  ["image", (random) => `image: ${JSON.stringify(random.pick(IMAGES))}`],
  ["user", (random) => `user: ${random.pick(["root", "app"])}`],
  ["command", () => "command: /app"],
  ["healthcheck", () => "healthcheck: {test: [CMD, 'true']}"],
  ["restart", () => "restart: always"],
];

const service: Generate = (random) => {
  const settings = SERVICE_SETTINGS.flatMap(([, write]) =>
    random.chance(0.4) ? [write(random)] : []
  );

  const parent = random.chance(0.15)
    ? [
        random.chance(0.5)
          ? `extends: {file: common.yaml, service: ${random.pick(SERVICE_NAMES)}}`
          : "extends: api",
      ]
    : [];

  const lines = [...settings, ...parent];

  return lines.length === 0
    ? " {image: 'acme/app:1'}"
    : lines.map((line) => `\n    ${line}`).join("");
};

const composeDocument: Generate = (random) =>
  [
    "services:",
    ...SERVICE_NAMES.flatMap((name) =>
      random.chance(0.6) ? [["  ", name, ":", service(random)].join("")] : []
    ),
    ...(random.chance(0.05) ? ["include: [common.yaml]"] : []),
    "",
  ].join("\n");

const compose: Generate = (random) =>
  random.chance(0.2)
    ? `${composeDocument(random)}---\n${composeDocument(random)}`
    : composeDocument(random);

const VALUES = [
  "",
  "/tmp",
  "127.0.0.1",
  "8080:80",
  "/var/run/docker.sock:/one",
  "/tmp:/two",
  "build",
  "/dev/sda:/dev/one",
];

const dotenv: Generate = (random) =>
  ["A", "B", "TARGET"]
    .flatMap((name) =>
      random.chance(0.6) ? [`${name}=${random.pick(VALUES)}\n`] : []
    )
    .join("");

const OTHER_FILES: readonly (readonly [file: string, Generate])[] = [
  ["compose.override.yaml", compose],
  ["compose.prod.yaml", compose],
  ["common.yaml", compose],
  ["web/Dockerfile", dockerfile],
  [".env", dotenv],
];

const generateProject: Generate<Project> = (random) => ({
  Dockerfile: dockerfile(random),
  "compose.yaml": compose(random),
  ...Object.fromEntries(
    OTHER_FILES.flatMap(([file, write]) =>
      random.chance(0.5) ? [[file, write(random)] as const] : []
    )
  ),
});

/** What the inputs aim at, and how to write one. */
export const PROJECTS = {
  dockerfile: (random) => ({ Dockerfile: dockerfile(random) }),
  mounts: (random) =>
    Object.fromEntries(
      ["compose.yaml", "compose.override.yaml", ".env"].map((file) => [
        file,
        file === ".env" ? dotenv(random) : compose(random),
      ])
    ),
  project: generateProject,
} satisfies Record<string, Generate<Project>>;

const PATTERN_PARTS = [
  "*",
  "*",
  "**",
  "**/",
  "/",
  "?",
  "a",
  "b",
  ".yaml",
  "\u{1F433}",
  "\uD83D",
  "\uDC33",
  "é",
];

const PATH_PARTS = [
  "/",
  "/",
  "a",
  "b",
  "ab",
  ".yaml",
  "\u{1F433}",
  "\uD83D",
  "\uDC33",
  "é",
  "\n",
];

const join = (random: Random, parts: readonly string[]): string =>
  Array.from({ length: 1 + random.below(8) }, () => random.pick(parts)).join(
    ""
  );

/** A pattern of `ignore.files` and a path for it. */
export const generateIgnore = (random: Random) => ({
  path: join(random, PATH_PARTS),
  pattern: join(random, PATTERN_PARTS),
});
