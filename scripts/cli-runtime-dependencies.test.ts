import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";

import cliManifest from "../packages/docker-doctor/package.json" with { type: "json" };
import { splitDoc } from "./docs-text";
import {
  COMMANDS,
  commandsOf,
  isExact,
  packageOf,
  packagesRunBy,
} from "./shell-commands";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURES = "packages/docker-doctor/test/fixtures/";
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const TEXT_FILE = /\.(?:[cm]?[jt]s|[jt]sx|css|json|mdx|ya?ml)$/u;
const SHEBANG = /^#!.*/u;

// Relative paths, `#` subpaths, the tsconfig aliases, URLs, and Bun's own modules.
const LOCAL_SPECIFIER =
  /^(?:[#./]|@\/|@docker-doctor\/docker-doctor\/|[a-z][\w+.-]*:|bun$)/u;

const COMMENT = String.raw`\/\*[\s\S]*?\*\/`;
const STRING = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`;
const SPECIFIER = String.raw`["'](?<specifier>[^"'\n]+)["']`;

// Bun leaves out what an import only takes as a type, so these are read here. A
// comment, a template, a regular expression and a string come first or last in
// the pattern to be passed over whole, with any import that stands in them.
const TYPE_IMPORT_RE = new RegExp(
  [
    String.raw`(?:^[ \t]*\/\/\/\s*<reference\s+types\s*=\s*|(?<![\w$.])(?:import\s*\(\s*|(?:import|export)\s(?:\/\/.*|${COMMENT}|[^"'\x60;=()/])*?\bfrom\s*))${SPECIFIER}`,
    String.raw`\/\/.*`,
    COMMENT,
    String.raw`\x60(?:\\[\s\S]|[^\\\x60])*\x60`,
    String.raw`(?<=(?:^|[(,=:[!&|?{};>]|\breturn)\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/`,
    STRING,
  ].join("|"),
  "gmu"
);

const CSS_IMPORT_RE = new RegExp(
  [
    COMMENT,
    String.raw`@(?:import|plugin|reference)\s+(?<url>url\(\s*)?["']?(?<specifier>[^"'()\s;]+)`,
    STRING,
  ].join("|"),
  "gu"
);

const MDX_IMPORT_RE =
  /^(?:import|export)\s(?:[^"'`;=()]*\bfrom\s*)?["'](?<specifier>[^"']+)["']/gmu;

const PRE_RE = /<pre[\s>][\s\S]*?<\/pre>/gu;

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

// What every runner has: the builtins of the shell, then its programs.
const SYSTEM_COMMANDS = new Set(
  [
    ". : [ [[ alias bg break builtin case cd command continue declare echo eval",
    "exec exit export false fg for getopts hash jobs kill let local popd printf",
    "pushd pwd read readonly return select set shift shopt source test times trap",
    "true type ulimit umask unalias unset wait",
    "awk base64 basename bash cat chmod chown cmp comm cp curl cut date dd df diff",
    "dirname docker du env expr file find gh git grep gunzip gzip head hostname id",
    "jq ln ls make mkdir mktemp mv nice nohup openssl paste perl ps python3",
    "readlink realpath rm rmdir rsync sed seq sh sha256sum shasum sleep sort split",
    "ssh stat sudo tail tar tee time timeout touch tr uname uniq unzip wc wget",
    "which whoami xargs xxd yes zip",
    "bun bunx corepack node npm npx",
  ].flatMap((line) => line.split(" "))
);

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
  [...text.matchAll(pattern)].flatMap(({ groups }) => groups?.specifier ?? []);

// `url("a.css")` names a file. So does a word that is one next to the page.
const cssSpecifiers = (file: string, text: string): string[] =>
  [...text.matchAll(CSS_IMPORT_RE)].flatMap(({ groups }) => {
    const { specifier, url } = groups ?? {};

    const isFile =
      specifier === undefined ||
      (url !== undefined && /^[^/]+\.css$/u.test(specifier)) ||
      existsSync(path.join(ROOT, path.dirname(file), specifier));

    return isFile ? [] : [specifier];
  });

const importSpecifiers = (file: string, text: string): string[] => {
  if (file.endsWith(".css")) {
    return cssSpecifiers(file, text);
  }

  if (file.endsWith(".mdx")) {
    const page = splitDoc(text.replaceAll(PRE_RE, "")).blocks;

    return page.flatMap((block) => specifiersOf(block.text, MDX_IMPORT_RE));
  }

  return MODULE_FILE.test(file)
    ? new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" })
        .scanImports(text.replace(SHEBANG, ""))
        .map((found) => found.path)
    : [];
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

  const values = importedPackages(file, text);

  return toPackages(specifiersOf(text, TYPE_IMPORT_RE)).filter(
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

const scriptsOf = ({ scripts }: JsonFields): [name: string, text: string][] =>
  isJsonObject(scripts)
    ? Object.entries<unknown>({ ...scripts }).flatMap(([name, text]) =>
        isString(text) ? [[name, text]] : []
      )
    : [];

const scriptWords = (manifest: JsonFields): string[] =>
  scriptsOf(manifest).flatMap(([, text]) => commandsOf(text).flat());

// The packages whose commands a script runs. A path is a file of the repository,
// and a word with a `$` is not known here.
const scriptPackages = (script: string): string[] =>
  commandsOf(script)
    .flatMap((words) => {
      const run = packagesRunBy(words).filter((spec) => !isExact(spec));

      return run.length > 0 ? run : words.slice(0, 1);
    })
    .filter((word) => !(SYSTEM_COMMANDS.has(word) || /^[^@]*[/$]/u.test(word)))
    .map(packageOf);

// `a.ts:3`, at the first line that holds one of the texts.
const placeOf = (file: string, ...texts: string[]): string => {
  const line = readText(file)
    .split("\n")
    .findIndex((content) => texts.some((text) => content.includes(text)));

  return line === -1 ? file : `${file}:${line + 1}`;
};

const keyPlace = (file: string, key: string): string =>
  placeOf(file, `"${key}":`);

const importPlace = (file: string, name: string): string =>
  placeOf(
    file,
    ...['"', "'", "("].flatMap((start) =>
      ['"', "'", ")", "/"].map((end) => start + name + end)
    )
  );

const undeclaredCommands = (manifest: JsonFields): [string, string][] => {
  const declared = declaredPackages(manifest);

  return scriptsOf(manifest).flatMap(([script, text]) =>
    scriptPackages(text)
      .filter((name) => !declared.includes(name))
      .map((name): [string, string] => [script, name])
  );
};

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
  const manifestFile = path.join(workspace, "package.json");
  const manifest = readJson(manifestFile);
  const files = filesOf(workspace);

  test("every package it imports is in its package.json", () => {
    const undeclared = files.flatMap((file) =>
      undeclaredPackages(manifest, file, readText(file)).map(
        (name) =>
          `${importPlace(file, name)} imports ${name}. Add it to ${manifestFile}.`
      )
    );

    expect(undeclared).toEqual([]);
  });

  test("every command its scripts run is in its package.json", () => {
    const undeclared = undeclaredCommands(manifest).map(
      ([script, name]) =>
        `${keyPlace(manifestFile, script)}, script "${script}" runs ${name}. Add its package to ${manifestFile}. If the package has another name, add both to COMMANDS in scripts/shell-commands.ts. If every machine has the command, add it to SYSTEM_COMMANDS.`
    );

    expect(undeclared).toEqual([]);
  });

  test("every package in its package.json is used", () => {
    // The code samples of a page name packages that the site does not load.
    const sources = files
      .filter((file) => !file.endsWith(".mdx"))
      .map(readText);

    const imported = files.flatMap((file) => {
      const text = readText(file);

      return [...importedPackages(file, text), ...typePackages(file, text)];
    });

    const used = new Set([...imported, ...imported.map(typesPackage)]);
    const commands = scriptWords(manifest);

    const unused = declaredPackages(manifest)
      .filter(
        (name) =>
          !LOADED_BY.has(name) &&
          !commands.includes(COMMANDS.get(name) ?? name) &&
          !used.has(name) &&
          !isNamedIn(name, sources)
      )
      .map(
        (name) =>
          `${keyPlace(manifestFile, name)} declares ${name}, which nothing here uses. Remove it, or add it to LOADED_BY with what loads it.`
      );

    expect(unused).toEqual([]);
  });
});

test.each([
  ["foo --all", ["foo"]],
  ["tsc && foo", ["typescript", "foo"]],
  ["tsc ; foo", ["typescript", "foo"]],
  ["tsc || foo", ["typescript", "foo"]],
  ["tsc | foo", ["typescript", "foo"]],
  ["(tsc)", ["typescript"]],
  ["NODE_OPTIONS='--a --b' tsc", ["typescript"]],
  ["A=1 B=2 foo", ["foo"]],
  ["npx tsc", ["typescript"]],
  ["bunx foo", ["foo"]],
  ["bun x foo@latest", ["foo@latest"]],
  ["bunx @a/b", ["@a/b"]],
  ["npx foo@1.2.3", []],
  ["node scripts/a.mjs", []],
  ["rm -rf dist && cd src && echo foo", []],
  ["test -d dist || exit 1", []],
  ["./x.sh", []],
  ["scripts/x.sh foo", []],
  ["bun run foo", []],
  ["A=1", []],
])("the script %j needs %j", (script, packages) => {
  expect(undeclaredCommands({ scripts: { a: script } })).toEqual(
    packages.map((name) => ["a", name])
  );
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
    ["a.ts", 'export type B = import("pad").A;'],
    ["a.ts", "let b: Map<string, import('pad/types').A>;"],
    ["a.ts", '/// <reference types="pad" />\nexport {};'],
    ["a.d.ts", 'declare module "x" {\n  import type { A } from "pad";\n}'],
    ["a.d.ts", 'declare module "x" {\n  export { A } from "pad";\n}'],
    ["a.ts", 'import type {\n  // it\'s one\n  A,\n} from "pad";'],
    ["a.ts", 'const a = /[`"/]/u;\nimport type { A } from "pad";'],
    ["a.css", '@import "pad";'],
    ["a.css", '@import "pad/a.css";'],
    ["a.css", 'a { content: "x"; }\n@import "pad";'],
    ["a.css", "@import url(pad/a.css) layer(base);"],
    ["a.css", '@plugin "pad";'],
    ["a.mdx", '---\ntitle: A\n---\n\nimport { A } from "pad";\n\n<A />'],
    ["a.mdx", 'import {\n  A,\n} from "pad";'],
    ["a.mdx", 'import "pad";'],
    ["a.mdx", '~~~ts\na\n~~~\n\nimport "pad";'],
    ["a.mdx", '{/* a */}\n\n<pre>a</pre>\n\nimport "pad";'],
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
    ["a.ts", 'const text = `\n  import type { A } from "pad";\n`;'],
    ["a.ts", "const text = 'import(\"pad\")';"],
    ["a.ts", '/**\n  import type { A } from "pad";\n*/\n// import("pad")'],
    ["a.ts", 'const text = `\n/// <reference types="pad" />\n`;'],
    ["a.ts", 'import { a } from "own/b";'],
    ["a.css", '@import "./b.css"; @import "https://example.com/a.css";'],
    ["a.css", '/* @import "pad"; */'],
    ["a.css", '@import url("pad.css");'],
    ["a.css", 'a::before { content: "@import x"; }'],
    ["apps/web/app/a.css", '@import "globals.css";'],
    ["a.mdx", '```ts\nimport { a } from "pad";\n```'],
    ["a.mdx", '~~~ts\nimport { a } from "pad";\n~~~'],
    ["a.mdx", '````md\n```ts\nimport { a } from "pad";\n```\n````'],
    ["a.mdx", '- a\n\n  ```ts\nimport { a } from "pad";\n  ```'],
    ["a.mdx", '{/*\nimport { a } from "pad";\n*/}'],
    ["a.mdx", '<pre>\nimport { a } from "pad";\n</pre>'],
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
