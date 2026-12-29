import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The config is read in the main thread and the rules run in another one. Not
// every object can go from one to the other.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const RUN_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 30_000;

const SEVERITIES = `{ "docker-doctor/no-root-user": "off" }`;

let project = "";

beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), "dd-config-thread-"));
  fs.writeFileSync(
    path.join(project, "Dockerfile"),
    'FROM alpine:3.21\nCMD ["sh"]\n'
  );
  fs.mkdirSync(path.join(project, "skipped"));
  fs.writeFileSync(path.join(project, "skipped", "Dockerfile"), "FROM a:b\n");
  fs.writeFileSync(
    path.join(project, "rules.mjs"),
    'const off = "off";\nexport { off as "docker-doctor/no-root-user" };\n'
  );
});

afterEach(() => {
  fs.rmSync(project, { force: true, recursive: true });
});

const scan = async (rules: string, files: string) => {
  fs.writeFileSync(
    path.join(project, "docker-doctor.config.mjs"),
    `import * as module from "./rules.mjs";
export default { ignore: { files: ${files} }, rules: ${rules} };
`
  );

  const proc = Bun.spawn(["node", CLI, project, "--json"], {
    stderr: "pipe",
    stdout: "pipe",
    timeout: RUN_TIMEOUT_MS,
  });

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { report: stdout, stderr };
};

test(
  "the rule that these configs turn off is on without one",
  async () => {
    const { report } = await scan("{}", "[]");

    expect(report).toContain('"docker-doctor/no-root-user"');
    expect(report).toContain('"skipped/Dockerfile"');
  },
  TEST_TIMEOUT_MS
);

test.each([
  ["a module", "module", '["skipped"]'],
  ["a proxy", `new Proxy(${SEVERITIES}, {})`, 'new Proxy(["skipped/**"], {})'],
  [
    "a Map with keys of its own",
    `Object.assign(new Map(), ${SEVERITIES})`,
    '["skipped/**"]',
  ],
  [
    "a class",
    'new (class { get "docker-doctor/no-root-user"() { return "off"; } })()',
    '["skipped/**"]',
  ],
])(
  "the settings of a config count when its rules are %s",
  async (_name, rules, files) => {
    const { report, stderr } = await scan(rules, files);

    expect(stderr).toBe("");
    expect(JSON.parse(report)).toMatchObject({ analyzedFiles: 1 });
    expect(report).not.toContain('"docker-doctor/no-root-user"');
  },
  TEST_TIMEOUT_MS
);
