/**
 * Mirrors the Docker Sandboxes kit's version and CLI pin from
 * `kits/docker-doctor/package.json`, the file Changesets manages, into
 * `kits/docker-doctor/docker-doctor.yaml`, the Kit Specification v3
 * descriptor that `docker buildx build` publishes, and the kit version into
 * the install examples of the kit docs and the homepage. The CLI pin also
 * goes to the pinned `npx` example of the CI guide.
 *
 *   bun run kit:sync           rewrite the descriptor and the docs
 *   bun run kit:sync --check   exit 1 if any of them is out of sync
 *
 * The descriptor carries the kit version on its `version:` line and the CLI
 * pin as the default of its `cliVersion` arg, which the frontend expands
 * into `provides` and hands to the recipe as a build arg.
 *
 * `changeset:version` runs the rewrite after `changeset version`, so the
 * Version Packages PR carries both files. CI's Format job runs it too and
 * fails on drift.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const KIT_DIR = path.join(ROOT, "kits/docker-doctor");
const DESCRIPTOR_PATH = path.join(KIT_DIR, "docker-doctor.yaml");

const DOC_PATHS = [
  path.join(ROOT, "README.md"),
  path.join(ROOT, "packages/docker-doctor/README.md"),
  path.join(KIT_DIR, "README.md"),
  path.join(ROOT, "apps/web/content/docs/guides/docker-sandboxes.mdx"),
  path.join(ROOT, "apps/web/components/sections/sandboxes.tsx"),
];

const CLI_PIN_DOC_PATHS = [
  path.join(ROOT, "apps/web/content/docs/guides/ci-and-git-hooks.mdx"),
];

const KIT_TAG =
  /(?<image>docker\.io\/pungrumpy\/docker-doctor-kit:)(?<tag>\d+\.\d+\.\d+(?:-[\w.-]+)?)/gu;

// The last kit in the v2 format, which sbx before 0.51 still needs. The docs
// name it on purpose, so it never follows the current version.
const LAST_V2_KIT = "0.1.14";
const CLI_PACKAGE = "@docker-doctor/cli";

const CLI_PIN_EXAMPLE =
  /(?<package>@docker-doctor\/cli@)\d+\.\d+\.\d+(?:-[\w.-]+)?/gu;

const VERSION_LINE = /^version: "[^"]*"$/mu;
const CLI_PIN = /^(?<block> {2}cliVersion:\n {4}default: )"[^"]*"$/mu;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u;

interface KitPins {
  cliVersion: string;
  kitVersion: string;
}

interface KitManifest {
  version: string;
  dependencies?: Record<string, string>;
}

interface ManifestFields {
  dependencies?: unknown;
  version?: unknown;
}

const isJsonObject = (value: unknown): value is ManifestFields =>
  typeof value === "object" && value !== null;

const isString = (value: unknown): value is string => typeof value === "string";

const isDependencyMap = (value: unknown): value is Record<string, string> =>
  isJsonObject(value) && Object.values(value).every(isString);

const isKitManifest = (value: unknown): value is KitManifest =>
  isJsonObject(value) &&
  isString(value.version) &&
  (value.dependencies === undefined || isDependencyMap(value.dependencies));

export const syncKitDescriptor = (source: string, pins: KitPins): string => {
  if (!VERSION_LINE.test(source)) {
    throw new Error('The kit descriptor has no `version: "…"` line');
  }

  if (!CLI_PIN.test(source)) {
    throw new Error(
      'The kit descriptor has no `cliVersion` arg with a `default: "…"` line'
    );
  }

  return source
    .replace(VERSION_LINE, `version: "${pins.kitVersion}"`)
    .replace(CLI_PIN, `$<block>"${pins.cliVersion}"`);
};

export const syncKitDocs = (source: string, kitVersion: string): string =>
  source.replace(KIT_TAG, (match, image: string, tag: string) =>
    tag === LAST_V2_KIT ? match : `${image}${kitVersion}`
  );

export const syncCliPin = (source: string, cliVersion: string): string =>
  source.replace(CLI_PIN_EXAMPLE, `$<package>${cliVersion}`);

const readPins = async (): Promise<KitPins> => {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(KIT_DIR, "package.json"), "utf-8")
  );

  if (!isKitManifest(manifest)) {
    throw new Error(
      "kits/docker-doctor/package.json is not a package manifest"
    );
  }

  const cliVersion = manifest.dependencies?.[CLI_PACKAGE];

  if (
    cliVersion === undefined ||
    cliVersion === "" ||
    !EXACT_VERSION.test(cliVersion)
  ) {
    throw new Error(
      `kits/docker-doctor/package.json must pin ${CLI_PACKAGE} to an exact version (got ${cliVersion ?? "nothing"}); the pin is what makes Changesets bump the kit on every CLI release.`
    );
  }

  if (!EXACT_VERSION.test(manifest.version)) {
    throw new Error(
      `kits/docker-doctor/package.json has an invalid version: ${manifest.version}`
    );
  }

  return { cliVersion, kitVersion: manifest.version };
};

interface SyncTarget {
  path: string;
  sync: (source: string) => string;
}

const syncFile = async (
  target: SyncTarget,
  checkOnly: boolean,
  summary: string
): Promise<boolean> => {
  const name = path.relative(ROOT, target.path);
  const before = await readFile(target.path, "utf-8");
  const after = target.sync(before);

  if (after === before) {
    console.log(`${name} already in sync (${summary})`);

    return true;
  }

  if (checkOnly) {
    console.error(
      `${name} is out of sync with kits/docker-doctor/package.json (${summary}). Run \`bun run kit:sync\``
    );

    return false;
  }

  await writeFile(target.path, after);
  console.log(`${name} updated (${summary})`);

  return true;
};

const main = async (): Promise<void> => {
  const checkOnly = process.argv.includes("--check");
  const pins = await readPins();
  const summary = `kit ${pins.kitVersion}, ${CLI_PACKAGE}@${pins.cliVersion}`;

  const targets: SyncTarget[] = [
    {
      path: DESCRIPTOR_PATH,
      sync: (source) => syncKitDescriptor(source, pins),
    },
    ...DOC_PATHS.map((docPath) => ({
      path: docPath,
      sync: (source: string) => syncKitDocs(source, pins.kitVersion),
    })),
    ...CLI_PIN_DOC_PATHS.map((docPath) => ({
      path: docPath,
      sync: (source: string) => syncCliPin(source, pins.cliVersion),
    })),
  ];

  const results = await Promise.all(
    targets.map(async (target) => await syncFile(target, checkOnly, summary))
  );

  if (results.includes(false)) {
    process.exitCode = 1;
  }
};

if (import.meta.main) {
  await main();
}
