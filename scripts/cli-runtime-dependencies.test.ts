import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";

import cliManifest from "../packages/docker-doctor/package.json" with { type: "json" };

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURES = "packages/docker-doctor/test/fixtures/";
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const TEXT_FILE = /\.(?:[cm]?[jt]s|[jt]sx|css|json|ya?ml)$/u;
const SHEBANG = /^#!.*/u;

// Relative paths, the tsconfig aliases, and Bun's own modules.
const LOCAL_SPECIFIER =
  /^(?:[./]|@\/|@docker-doctor\/docker-doctor\/|bun(?::|$))/u;

// One line of bun.lock is one package. The registry gives an exact version
// and a hash. A git or tarball source has a URL where the version goes.
const LOCKED_PACKAGE = /^ {4}"[^"]+": \["/u;
const WORKSPACE_ENTRY = /": \["[^"]+@workspace:[^"]+"/u;
const REGISTRY_ENTRY = /": \["@?[^"@]+@\d[\w.+-]*", "", .*"sha512-[^"]+"\],$/u;

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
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

interface JsonFields {
  dependencies?: unknown;
  devDependencies?: unknown;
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

const trackedFiles = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT })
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

const importedPackages = (file: string): string[] =>
  new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" })
    .scanImports(readText(file).replace(SHEBANG, ""))
    .map((found) => found.path)
    .filter(
      (specifier) => !LOCAL_SPECIFIER.test(specifier) && !isBuiltin(specifier)
    )
    .map(packageName);

const scriptWords = (manifest: JsonFields): string[] =>
  isJsonObject(manifest.scripts)
    ? Object.values(manifest.scripts)
        .filter(isString)
        .flatMap((script) => script.split(" "))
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
    const undeclared = files
      .filter((file) => MODULE_FILE.test(file))
      .flatMap((file) =>
        importedPackages(file)
          .filter((name) => !declared.includes(name))
          .map((name) => `${file} imports ${name}`)
      );

    expect(undeclared).toEqual([]);
  });

  test("every package in its package.json is used", () => {
    const sources = files.map(readText);
    const commands = scriptWords(manifest);

    const unused = declared.filter(
      (name) =>
        !LOADED_BY.has(name) &&
        !commands.includes(COMMANDS.get(name) ?? name) &&
        !isNamedIn(name, sources)
    );

    expect(
      unused,
      "Remove the package, or add it to LOADED_BY with what loads it."
    ).toEqual([]);
  });
});
