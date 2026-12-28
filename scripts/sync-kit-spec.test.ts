import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRandom } from "../packages/core/test/random";
import { syncCliPin, syncKitDescriptor, syncKitDocs } from "./sync-kit-spec";

const ROOT = path.join(import.meta.dir, "..");
const DESCRIPTOR = path.join(ROOT, "kits/docker-doctor/docker-doctor.yaml");
const KIT_README = path.join(ROOT, "kits/docker-doctor/README.md");

const SANDBOXES_GUIDE = path.join(
  ROOT,
  "apps/web/content/docs/guides/docker-sandboxes.mdx"
);

const HOMEPAGE_SANDBOXES = path.join(
  ROOT,
  "apps/web/components/sections/sandboxes.tsx"
);

const CI_GUIDE = path.join(
  ROOT,
  "apps/web/content/docs/guides/ci-and-git-hooks.mdx"
);

const CLI_MANIFEST = path.join(ROOT, "packages/docker-doctor/package.json");
const KIT_MANIFEST = path.join(ROOT, "kits/docker-doctor/package.json");
const CONTEXT_COMMAND = /run `docker-doctor(?<args>[^`]*)`/u;
const MANIFEST_VERSION = /^ {2}"version": "(?<version>[^"]+)",$/mu;

const changedLines = (before: string, after: string): string[] => {
  const old = before.split("\n");

  return after.split("\n").filter((line, index) => line !== old[index]);
};

describe("syncKitDescriptor", () => {
  test("rewrites only the kit version and the CLI pin in the real descriptor", () => {
    const before = fs.readFileSync(DESCRIPTOR, "utf-8");

    const after = syncKitDescriptor(before, {
      cliVersion: "8.8.8",
      kitVersion: "9.9.9",
    });

    expect(changedLines(before, after)).toEqual([
      'version: "9.9.9"',
      '    default: "8.8.8"',
    ]);
  });

  test("refuses a v2 spec.yaml, which has no cliVersion arg", () => {
    const v2 = [
      'schemaVersion: "2"',
      'version: "0.1.14"',
      "        npm install -g @docker-doctor/cli@0.9.1",
      "",
    ].join("\n");

    expect(() =>
      syncKitDescriptor(v2, { cliVersion: "0.9.1", kitVersion: "0.1.14" })
    ).toThrow("cliVersion");
  });

  test("refuses a descriptor whose version is not a quoted literal", () => {
    const unquoted = [
      "version: 0.1.14",
      "args:",
      "  cliVersion:",
      '    default: "0.9.1"',
      "",
    ].join("\n");

    expect(() =>
      syncKitDescriptor(unquoted, { cliVersion: "0.9.1", kitVersion: "0.1.14" })
    ).toThrow("version");
  });
});

describe("syncKitDocs", () => {
  test("moves the install example to the new version in the real docs", () => {
    for (const doc of [KIT_README, SANDBOXES_GUIDE, HOMEPAGE_SANDBOXES]) {
      const before = fs.readFileSync(doc, "utf-8");
      const changed = changedLines(before, syncKitDocs(before, "9.9.9"));

      expect(changed).toHaveLength(1);
      expect(changed[0]).toContain("docker-doctor-kit:9.9.9 claude");
    }
  });

  test("keeps the last v2 kit and the latest tag", () => {
    const source = [
      "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:0.2.3 claude",
      "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:0.1.14 claude",
      "-t docker.io/pungrumpy/docker-doctor-kit:latest",
    ].join("\n");

    expect(syncKitDocs(source, "0.2.4").split("\n")).toEqual([
      "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:0.2.4 claude",
      "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:0.1.14 claude",
      "-t docker.io/pungrumpy/docker-doctor-kit:latest",
    ]);
  });
});

describe("syncCliPin", () => {
  test("moves the pinned CLI example to the new version and leaves latest alone", () => {
    const before = fs.readFileSync(CI_GUIDE, "utf-8");
    const changed = changedLines(before, syncCliPin(before, "9.9.9"));

    expect(changed).toEqual(["npx --yes @docker-doctor/cli@9.9.9 . --verbose"]);
  });
});

test("the CI guide pins the CLI version in packages/docker-doctor/package.json", () => {
  const version = MANIFEST_VERSION.exec(fs.readFileSync(CLI_MANIFEST, "utf-8"))
    ?.groups?.version;

  expect(version).toBeDefined();

  expect(fs.readFileSync(CI_GUIDE, "utf-8")).toContain(
    `npx --yes @docker-doctor/cli@${version} . --verbose`
  );
});

test("the homepage copies the kit version in kits/docker-doctor/package.json", () => {
  const version = MANIFEST_VERSION.exec(fs.readFileSync(KIT_MANIFEST, "utf-8"))
    ?.groups?.version;

  expect(version).toBeDefined();

  expect(fs.readFileSync(HOMEPAGE_SANDBOXES, "utf-8")).toContain(
    `sbx run --kit docker.io/pungrumpy/docker-doctor-kit:${version} claude`
  );
});

test("the committed kit descriptor and docs match kits/docker-doctor/package.json", () => {
  const result = Bun.spawnSync(
    ["bun", path.join(ROOT, "scripts/sync-kit-spec.ts"), "--check"],
    { cwd: ROOT }
  );

  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

test("a new kit version reaches every page that names the kit", () => {
  const manifest = fs.readFileSync(KIT_MANIFEST, "utf-8");
  const version = MANIFEST_VERSION.exec(manifest)?.groups?.version ?? "";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-kit-"));

  const pages = Bun.spawnSync(
    ["git", "grep", "-lF", `docker-doctor-kit:${version}`],
    { cwd: ROOT }
  )
    .stdout.toString()
    .trim()
    .split("\n");

  try {
    for (const file of [
      ...pages,
      "scripts/sync-kit-spec.ts",
      ...[CI_GUIDE, CLI_MANIFEST, DESCRIPTOR, KIT_MANIFEST].map((source) =>
        path.relative(ROOT, source)
      ),
    ]) {
      fs.cpSync(path.join(ROOT, file), path.join(root, file));
    }

    fs.writeFileSync(
      path.join(root, path.relative(ROOT, KIT_MANIFEST)),
      manifest.replace(`"version": "${version}"`, '"version": "9.9.9"')
    );

    const { exitCode } = Bun.spawnSync(
      [process.execPath, path.join(root, "scripts/sync-kit-spec.ts")],
      { cwd: root }
    );

    const moved = pages.filter((file) => {
      const text = fs.readFileSync(path.join(root, file), "utf-8");

      return (
        text.includes("docker-doctor-kit:9.9.9") &&
        !text.includes(`docker-doctor-kit:${version}`)
      );
    });

    expect(exitCode).toBe(0);
    expect(pages.length).toBeGreaterThan(1);
    expect(moved).toEqual(pages);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

const syncAll = (
  [spec, docs, pin]: [string, string, string],
  kitVersion: string,
  cliVersion: string
): [string, string, string] => [
  syncKitDescriptor(spec, { cliVersion, kitVersion }),
  syncKitDocs(docs, kitVersion),
  syncCliPin(pin, cliVersion),
];

test("a second sync changes nothing, and a later sync wins", () => {
  const descriptor = fs.readFileSync(DESCRIPTOR, "utf-8");
  const readme = fs.readFileSync(KIT_README, "utf-8");
  const guide = fs.readFileSync(CI_GUIDE, "utf-8");

  for (let seed = 1; seed <= 200; seed += 1) {
    const random = createRandom(seed);
    const digit = (): number => Math.floor(random() * 30);

    // From 1.0.0 up, so no version is the last v2 kit, which never moves.
    const version = (): string => {
      const release = `${digit() + 1}.${digit()}.${digit()}`;

      return random() < 0.3 ? `${release}-beta.${digit()}` : release;
    };

    const [kit, cli] = [version(), version()];
    const source: [string, string, string] = [descriptor, readme, guide];
    const direct = syncAll(source, kit, cli);
    const later = syncAll(syncAll(source, version(), version()), kit, cli);

    expect({ seed, synced: syncAll(direct, kit, cli) }).toEqual({
      seed,
      synced: direct,
    });

    expect({ seed, synced: later }).toEqual({ seed, synced: direct });
  }
});

const scanKit = (args: string[]): string =>
  Bun.spawnSync(
    [
      process.execPath,
      path.join(ROOT, "packages/docker-doctor/src/cli.ts"),
      ...args,
    ],
    {
      cwd: path.join(ROOT, "kits/docker-doctor"),
      env: { NO_COLOR: "1", PATH: process.env.PATH ?? "" },
    }
  ).stdout.toString();

test("the kit's own recipe has no finding", () => {
  expect(JSON.parse(scanKit([".", "--json"]))).toMatchObject({
    analyzedFiles: 1,
    diagnostics: [],
    failures: [],
  });
});

test("the command in the kit's agent instructions prints each finding", () => {
  const context = fs.readFileSync(
    path.join(ROOT, "kits/docker-doctor/docker-doctor-context.md"),
    "utf-8"
  );

  const args = CONTEXT_COMMAND.exec(context)?.groups?.args ?? "";

  // Ignore comments do not count here, so the recipe has two findings.
  const output = scanKit([...args.split(" ").filter(Boolean), "--no-config"]);

  expect(output).toContain("docker-doctor/require-labels");
  expect(output).toContain("Help:");
});
