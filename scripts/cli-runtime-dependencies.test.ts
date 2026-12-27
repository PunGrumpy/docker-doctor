import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";

import cliManifest from "../packages/docker-doctor/package.json" with { type: "json" };

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURES = "packages/docker-doctor/test/fixtures/";
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const TEXT_FILE = /\.(?:[cm]?[jt]s|[jt]sx|css|json|mdx|ya?ml)$/u;
const SHEBANG = /^#!.*/u;

// Relative paths, `#` subpaths, the tsconfig aliases, URLs, and Bun's own modules.
const LOCAL_SPECIFIER =
  /^(?:[#./]|@\/|@docker-doctor\/docker-doctor\/|[a-z][\w+.-]*:|bun$)/u;

// Bun leaves out what an import only takes as a type. Without the word `type`
// it reads the same line as an import of a value.
const IMPORT_HEAD_RE = /^(?:import|export)\s[^"'`;=()]*\bfrom(?=\s*["'])/gmu;

const TYPE_WORD_RE = /\btype\s+(?!as\b|from\b|,)/gu;

const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//gu;

const CSS_IMPORT_RE =
  /@(?:import|plugin|reference)\s+(?:url\()?["']?(?<specifier>[^"'()\s;]+)/gu;

const MDX_FENCE_RE = /^```/mu;

const MDX_IMPORT_RE =
  /^(?:import|export)\s(?:[^"'`;=()]*\bfrom\s*)?["'](?<specifier>[^"']+)["']/gmu;

// One line of bun.lock is one package. The registry gives an exact version
// and a hash. A git or tarball source has a URL where the version goes.
const LOCKED_PACKAGE = /^ {4}"[^"]+": \["/u;
const WORKSPACE_ENTRY = /": \["[^"]+@workspace:[^"]+"/u;
const REGISTRY_ENTRY = /": \["@?[^"@]+@\d[\w.+-]*", "", .*"sha512-[^"]+"\],$/u;

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

// Packages no file of their workspace names, and what loads each one.
const LOADED_BY = new Map([
  ["@gdp-ts/core", "ultracite/oxlint/gdp"],
  ["@docker-doctor/cli", "kit:sync, which copies the pin into the kit"],
  ["@types/bun", "the types of bun:test and Bun"],
  ["@types/mdx", "the types of mdx/types"],
  ["@types/node", "the types of node: modules"],
  ["@types/react", "the types of react"],
  ["@types/react-dom", "the types of react-dom"],
  ["eslint-plugin-github", "selectJsPlugins in oxlint.config.ts"],
  ["eslint-plugin-sonarjs", "selectJsPlugins in oxlint.config.ts"],
  ["oxlint-plugin-react-doctor", "selectJsPlugins in oxlint.config.ts"],
  ["oxlint-tsgolint", "typeAware in oxlint.config.ts"],
  ["react-dom", "next and remotion, as a peer"],
  ["shiki", "fumadocs-core, as a peer"],
]);

// Commands that do not have the name of their package.
const COMMANDS = new Map([
  ["@changesets/cli", "changeset"],
  ["@remotion/cli", "remotion"],
  ["typescript", "tsc"],
]);

const PACKAGE_OF_COMMAND = new Map(
  [...COMMANDS].map(([name, command]) => [command, name])
);

// Commands of the machine, which no package brings.
const SYSTEM_COMMANDS = new Set(["bun", "git"]);

interface JsonFields {
  dependencies?: unknown;
  devDependencies?: unknown;
  name?: unknown;
  optionalDependencies?: unknown;
  peerDependencies?: unknown;
  scripts?: unknown;
}

const isJsonObject = (value: unknown): value is JsonFields =>
  typeof value === "object" && value !== null;

const isString = (value: unknown): value is string => typeof value === "string";

const readText = (file: string): string =>
  readFileSync(path.join(ROOT, file), "utf-8");

const readJson = (file: string): JsonFields => {
  const json: unknown = JSON.parse(readText(file));

  if (!isJsonObject(json)) {
    throw new Error(`${file} is not a JSON object`);
  }

  return json;
};

const declaredPackages = (manifest: JsonFields): string[] =>
  DEPENDENCY_FIELDS.flatMap((field) => {
    const packages = manifest[field];

    return isJsonObject(packages) ? Object.keys(packages) : [];
  });

// A new file counts before it is staged.
const trackedFiles = Bun.spawnSync(
  ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: ROOT }
)
  .stdout.toString()
  .split("\0")
  .filter(
    (file) =>
      TEXT_FILE.test(file) &&
      !file.startsWith(FIXTURES) &&
      existsSync(path.join(ROOT, file))
  );

const isManifest = (file: string): boolean =>
  path.basename(file) === "package.json";

const workspaces = trackedFiles.filter(isManifest).map(path.dirname);

const workspaceOf = (file: string): string =>
  workspaces.find((workspace) => file.startsWith(`${workspace}/`)) ?? ".";

const filesOf = (workspace: string): string[] =>
  trackedFiles.filter(
    (file) => !isManifest(file) && workspaceOf(file) === workspace
  );

const packageName = (specifier: string): string =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

const specifiersOf = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].map(({ groups }) => groups?.specifier ?? "");

const moduleSpecifiers = (file: string, text: string): string[] =>
  new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" })
    .scanImports(text.replace(SHEBANG, ""))
    .map((found) => found.path);

const importSpecifiers = (file: string, text: string): string[] => {
  if (file.endsWith(".css")) {
    return specifiersOf(text.replaceAll(CSS_COMMENT_RE, ""), CSS_IMPORT_RE);
  }

  if (file.endsWith(".mdx")) {
    // Every second part is a code sample.
    const page = text.split(MDX_FENCE_RE).filter((_, index) => index % 2 === 0);

    return specifiersOf(page.join(""), MDX_IMPORT_RE);
  }

  return MODULE_FILE.test(file) ? moduleSpecifiers(file, text) : [];
};

const toPackages = (specifiers: string[]): string[] => {
  const packages = specifiers.flatMap((specifier) =>
    LOCAL_SPECIFIER.test(specifier) || isBuiltin(specifier)
      ? []
      : [packageName(specifier)]
  );

  return [...new Set(packages)];
};

const importedPackages = (file: string, text: string): string[] =>
  toPackages(importSpecifiers(file, text));

const typePackages = (file: string, text: string): string[] => {
  if (!MODULE_FILE.test(file)) {
    return [];
  }

  const asValues = text.replaceAll(IMPORT_HEAD_RE, (head) =>
    head.replaceAll(TYPE_WORD_RE, "")
  );

  const values = importedPackages(file, text);

  return toPackages(moduleSpecifiers(file, asValues)).filter(
    (name) => !values.includes(name)
  );
};

// `@types/mdx` has the types of `mdx`, `@types/a__b` those of `@a/b`.
const typesPackage = (name: string): string =>
  `@types/${name.replace(/^@/u, "").replace("/", "__")}`;

const undeclaredPackages = (
  manifest: JsonFields,
  file: string,
  text: string
): string[] => {
  // A package can import itself by its own name.
  const known = new Set([...declaredPackages(manifest), manifest.name]);

  return [
    ...importedPackages(file, text).filter((name) => !known.has(name)),
    ...typePackages(file, text).filter(
      (name) => !known.has(name) && !known.has(typesPackage(name))
    ),
  ];
};

const scriptWords = (manifest: JsonFields): string[] =>
  isJsonObject(manifest.scripts)
    ? Object.values(manifest.scripts)
        .filter(isString)
        .flatMap((script) => script.split(" "))
    : [];

// The packages whose commands the scripts run.
const scriptPackages = ({ scripts }: JsonFields): string[] =>
  isJsonObject(scripts)
    ? Object.values(scripts)
        .filter(isString)
        .flatMap((script) => script.split("&&"))
        .map((command) => command.trim().replace(/^(?:\w+=\S*\s+)+/u, ""))
        .map((command) => command.split(" ")[0])
        .filter((command) => !SYSTEM_COMMANDS.has(command))
        .map((command) => PACKAGE_OF_COMMAND.get(command) ?? command)
    : [];

const isNamedIn = (name: string, sources: string[]): boolean =>
  ['"', "'"].some((quote) =>
    sources.some(
      (source) =>
        source.includes(`${quote}${name}${quote}`) ||
        source.includes(`${quote}${name}/`)
    )
  );

test.each(["dependencies", "optionalDependencies", "peerDependencies"])(
  "the published CLI declares no %s",
  (field) => {
    expect(
      cliManifest,
      "npm resolves a runtime dependency at install time, so pinning the CLI version would not pin the code it runs. Add the library to deps.alwaysBundle in packages/docker-doctor/tsdown.config.ts and list it under devDependencies instead."
    ).not.toHaveProperty(field);
  }
);

test("bun.lock takes every package from the registry, with a hash", () => {
  const entries = readText("bun.lock")
    .split("\n")
    .filter((line) => LOCKED_PACKAGE.test(line));

  expect(entries).not.toBeEmpty();
  expect(
    entries.filter(
      (line) => !(WORKSPACE_ENTRY.test(line) || REGISTRY_ENTRY.test(line))
    )
  ).toEqual([]);
});

describe.each(workspaces)("the dependencies of %s", (workspace) => {
  const manifest = readJson(path.join(workspace, "package.json"));
  const declared = declaredPackages(manifest);
  const files = filesOf(workspace);

  test("every package it imports is in its package.json", () => {
    const undeclared = files.flatMap((file) =>
      undeclaredPackages(manifest, file, readText(file)).map(
        (name) => `${file} imports ${name}`
      )
    );

    expect(undeclared).toEqual([]);
  });

  test("every command its scripts run is in its package.json", () => {
    expect(
      scriptPackages(manifest).filter((name) => !declared.includes(name)),
      "Declare the package, or add the command to COMMANDS or SYSTEM_COMMANDS."
    ).toEqual([]);
  });

  test("every package in its package.json is used", () => {
    // The code samples of a page name packages that the site does not load.
    const sources = files
      .filter((file) => !file.endsWith(".mdx"))
      .map(readText);

    const imported = new Set(
      files.flatMap((file) => importedPackages(file, readText(file)))
    );

    const commands = scriptWords(manifest);

    const unused = declared.filter(
      (name) =>
        !LOADED_BY.has(name) &&
        !commands.includes(COMMANDS.get(name) ?? name) &&
        !imported.has(name) &&
        !isNamedIn(name, sources)
    );

    expect(
      unused,
      "Remove the package, or add it to LOADED_BY with what loads it."
    ).toEqual([]);
  });
});

describe("the packages a file imports", () => {
  test.each([
    ["a.ts", 'import type { A } from "pad";'],
    ["a.ts", 'import type A from "pad";'],
    ["a.ts", 'import type * as A from "pad/types";'],
    ["a.ts", 'import { type A, type B } from "pad";'],
    ["a.ts", 'import {\n  type A,\n} from "pad";'],
    ["a.tsx", 'export type { A } from "pad";'],
    ["a.ts", 'import { a } from "pad";'],
    ["a.ts", 'await import("pad");'],
    ["a.css", '@import "pad";'],
    ["a.css", "@import url(pad/a.css) layer(base);"],
    ["a.css", '@plugin "pad";'],
    ["a.mdx", '---\ntitle: A\n---\n\nimport { A } from "pad";\n\n<A />'],
    ["a.mdx", 'import {\n  A,\n} from "pad";'],
    ["a.mdx", 'import "pad";'],
  ])("%s: %j needs pad", (file, text) => {
    expect(undeclaredPackages({}, file, text)).toEqual(["pad"]);

    for (const manifest of [
      { dependencies: { pad: "1.0.0" } },
      { devDependencies: { pad: "1.0.0" } },
      { optionalDependencies: { pad: "1.0.0" } },
      { peerDependencies: { pad: "1.0.0" } },
    ]) {
      expect(undeclaredPackages(manifest, file, text)).toEqual([]);
    }
  });

  test.each([
    ["a.ts", 'import "./b"; import "#b"; import "node:fs"; import "bun:test";'],
    ["a.ts", 'await import("https://example.com/a.js");'],
    ["a.ts", 'const text = `\nimport type { A } from "pad";\n`;'],
    ["a.ts", 'import { a } from "own/b";'],
    ["a.css", '@import "./b.css"; @import "https://example.com/a.css";'],
    ["a.css", '/* @import "pad"; */'],
    ["a.mdx", '```ts\nimport { a } from "pad";\n```'],
    ["a.mdx", 'Write `import "pad"` first.'],
  ])("%s: %j needs none", (file, text) => {
    expect(undeclaredPackages({ name: "own" }, file, text)).toEqual([]);
  });

  test.each([
    ["mdx/types", "@types/mdx"],
    ["@a/b", "@types/a__b"],
  ])("the types of %s can come from %s", (specifier, name) => {
    const manifest = { devDependencies: { [name]: "1.0.0" } };
    const read = (line: string) => undeclaredPackages(manifest, "a.ts", line);

    expect(read(`import type { A } from "${specifier}";`)).toEqual([]);
    expect(read(`import { a } from "${specifier}";`)).toHaveLength(1);
  });
});
