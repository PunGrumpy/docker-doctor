/**
 * Writes `packages/docker-doctor/THIRD-PARTY-LICENSES.md`, the licence
 * notices for every third-party package the published CLI bundles. It
 * builds the CLI, reads the `sources` of every sourcemap in its dist, and
 * copies the licence file each bundled package ships in node_modules.
 *
 *   bun run licenses:sync           rewrite the notices file
 *   bun run licenses:sync --check   exit 1 if the notices file is out of date
 *
 * The pre-commit hook and CI's Format job run it, so a newly bundled
 * library cannot ship without its notice.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI_DIR = path.join(ROOT, "packages/docker-doctor");
const DIST_DIR = path.join(CLI_DIR, "dist");
export const NOTICES_PATH = path.join(CLI_DIR, "THIRD-PARTY-LICENSES.md");

const NODE_MODULES = "/node_modules/";
const LICENSE_FILE = /^licen[cs]e(?:\.(?:md|txt))?$/iu;
const BACKTICK_RUN = /`+/gu;

// Licences whose only condition on a bundled copy is keeping the notice,
// which this file does. Anything else needs a person to read it first.
const ALLOWED_LICENSES = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "MIT",
]);

export interface BundledPackage {
  license: string;
  licenseText: string;
  name: string;
  version: string;
}

interface JsonFields {
  license?: unknown;
  name?: unknown;
  sources?: unknown;
  version?: unknown;
}

const isJsonObject = (value: unknown): value is JsonFields =>
  typeof value === "object" && value !== null;

const isString = (value: unknown): value is string => typeof value === "string";

const readSources = (mapPath: string): string[] => {
  const map: unknown = JSON.parse(readFileSync(mapPath, "utf-8"));

  if (
    !isJsonObject(map) ||
    !Array.isArray(map.sources) ||
    !map.sources.every(isString)
  ) {
    throw new Error(`${mapPath} is not a sourcemap with string sources`);
  }

  return map.sources;
};

// `.../node_modules/.bun/yaml@2.9.1/node_modules/yaml/dist/index.js` gives
// `.../node_modules/yaml`, and a scoped name keeps both of its segments.
// path.resolve gives backslashes on Windows, so they become `/` first.
export const packageDirectory = (resolvedPath: string): string | null => {
  const sourcePath = resolvedPath.replaceAll("\\", "/");
  const start = sourcePath.lastIndexOf(NODE_MODULES);

  if (start === -1) {
    return null;
  }

  const base = start + NODE_MODULES.length;
  const segments = sourcePath.slice(base).split("/");
  const nameLength = segments[0]?.startsWith("@") ? 2 : 1;

  return sourcePath.slice(0, base) + segments.slice(0, nameLength).join("/");
};

const readPackage = (directory: string): BundledPackage => {
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(directory, "package.json"), "utf-8")
  );

  if (
    !isJsonObject(manifest) ||
    !isString(manifest.name) ||
    !isString(manifest.version) ||
    !isString(manifest.license)
  ) {
    throw new Error(
      `${directory}/package.json has no string name, version and license`
    );
  }

  const id = `${manifest.name}@${manifest.version}`;

  if (!ALLOWED_LICENSES.has(manifest.license)) {
    throw new Error(
      `The CLI bundles ${id}, licensed ${manifest.license}. Check what that licence asks of a bundled copy, then add it to ALLOWED_LICENSES in scripts/sync-third-party-licenses.ts.`
    );
  }

  const licenseFile = readdirSync(directory).find((file) =>
    LICENSE_FILE.test(file)
  );

  if (licenseFile === undefined) {
    throw new Error(`The CLI bundles ${id}, which ships no licence file`);
  }

  return {
    license: manifest.license,
    licenseText: readFileSync(path.join(directory, licenseFile), "utf-8")
      .replaceAll("\r\n", "\n")
      .trim(),
    name: manifest.name,
    version: manifest.version,
  };
};

export const buildCli = (): void => {
  const result = Bun.spawnSync(
    [
      "bun",
      "x",
      "turbo",
      "run",
      "build",
      "--filter=@docker-doctor/cli",
      "--output-logs=errors-only",
    ],
    { cwd: ROOT, stderr: "pipe", stdout: "pipe" }
  );

  if (result.exitCode !== 0) {
    throw new Error(
      `Building @docker-doctor/cli failed:\n${result.stdout.toString()}${result.stderr.toString()}`
    );
  }
};

// Reads the CLI's current dist, so call buildCli first.
export const bundledPackages = (): BundledPackage[] => {
  const directories = new Set<string>();

  for (const file of readdirSync(DIST_DIR)) {
    if (file.endsWith(".map")) {
      for (const source of readSources(path.join(DIST_DIR, file))) {
        const directory = packageDirectory(path.resolve(DIST_DIR, source));

        if (directory !== null) {
          directories.add(directory);
        }
      }
    }
  }

  return [...directories]
    .map(readPackage)
    .toSorted(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.version.localeCompare(b.version, "en", { numeric: true })
    );
};

const fenceFor = (text: string): string => {
  const longest = Math.max(
    0,
    ...[...text.matchAll(BACKTICK_RUN)].map((match) => match[0].length)
  );

  return "`".repeat(Math.max(3, longest + 1));
};

export const renderNotices = (packages: BundledPackage[]): string => {
  const sections = packages.map((bundled) => {
    const fence = fenceFor(bundled.licenseText);

    return [
      `## ${bundled.name} ${bundled.version}`,
      "",
      `License: ${bundled.license}`,
      "",
      `${fence}text`,
      bundled.licenseText,
      fence,
    ].join("\n");
  });

  return `${[
    "# Third-party licenses",
    "",
    "`@docker-doctor/cli` bundles the packages below into its `dist` files. Each section holds the licence file that package ships.",
    "",
    "`bun run licenses:sync` generates this file from the CLI build. Do not edit it by hand.",
    ...sections.flatMap((section) => ["", section]),
  ].join("\n")}\n`;
};

const main = async (): Promise<void> => {
  const checkOnly = process.argv.includes("--check");
  const name = path.relative(ROOT, NOTICES_PATH);

  buildCli();
  const after = renderNotices(bundledPackages());

  const before = existsSync(NOTICES_PATH)
    ? await readFile(NOTICES_PATH, "utf-8")
    : "";

  if (after === before) {
    console.log(`${name} already in sync`);

    return;
  }

  if (checkOnly) {
    console.error(
      `${name} does not match the packages the CLI bundles. Run \`bun run licenses:sync\``
    );
    process.exitCode = 1;

    return;
  }

  await writeFile(NOTICES_PATH, after);
  console.log(`${name} updated`);
};

if (import.meta.main) {
  await main();
}
