import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the commands the skills give an agent, as written, against the CLI
// source. `npx` is a stand-in that starts it, and `<tmp>` is filled in the way
// the skills say.
const ROOT = path.join(import.meta.dir, "..");
const CLI = path.join(ROOT, "packages/docker-doctor/src/cli.ts");
const TIMEOUT_MS = 30_000;

// A command that hangs in `spawnSync` also stops the clock of its test, so it
// needs a limit of its own.
const COMMAND_TIMEOUT_MS = 20_000;

const read = (file: string): string =>
  fs.readFileSync(path.join(ROOT, file), "utf-8");

const only = (text: string, pattern: RegExp): string => {
  const found = [...text.matchAll(pattern)];

  expect(found).toHaveLength(1);

  return found[0]?.groups?.command ?? "";
};

const skill = read("skills/docker-doctor/SKILL.md");
const improve = read("skills/improve-docker/SKILL.md");
const plan = read("skills/improve-docker/references/plan-template.md");

const MAKES_DIRECTORY =
  /Run `(?<command>[^`]+)` once and put the path it prints in place of `<tmp>`/gu;

const doctor = {
  after: only(skill, /^(?<command>npx .*--baseline.*)$/gmu),
  badConfig: only(skill, /stderr says `(?<command>Failed [^`]+)`/gu),
  before: only(skill, /^(?<command>npx .*before\.json") .*BEFORE editing/gmu),
  directory: only(skill, MAKES_DIRECTORY),
  fromCommit: only(skill, /^(?<command>.*git archive -o .*)$/gmu),
  noCommit: only(skill, /there is no commit \(`(?<command>[^`]+)`\)/gu),
  plain: only(
    skill,
    /scan once after your change with `(?<command>npx [^`]+)`/gu
  ),
  suppressed: only(skill, /^(?<command>node -e .*)$/gmu),
};

const planned = {
  after: only(plan, /^- \[ \] `(?<command>npx [^`]*--baseline[^`]*)`/gmu),
  before: only(plan, /save a report: `(?<command>npx [^`]*)`/gu),
  directory: only(plan, MAKES_DIRECTORY),
  resolved: only(plan, /^- \[ \] `(?<command>node -e [^`]*)`/gmu),
};

const recon = {
  directory: only(
    improve,
    /in the directory `(?<command>[^`]+)` prints, shown here as `<tmp>`/gu
  ),
  scan: only(improve, /^(?<command>npx .*baseline\.json.*)$/gmu),
};

const DOCKERFILE = `FROM node:22-slim
WORKDIR /app
COPY . .
RUN npm ci
CMD ["node", "server.js"]
`;

const AS_NODE = DOCKERFILE.replace("CMD", "USER node\nCMD");

const RELATIVE_WORKDIR = DOCKERFILE.replace("WORKDIR /app", "WORKDIR app");

const HIDDEN = `# docker-doctor-ignore no-root-user\n${DOCKERFILE}`;

let bin = "";

beforeAll(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), "dd-skill-bin-"));

  fs.writeFileSync(
    path.join(bin, "npx"),
    `#!/bin/sh\ntest "$1" = "@docker-doctor/cli@latest" || exit 127\nshift\nexec "${process.execPath}" "${CLI}" "$@"\n`,
    { mode: 0o755 }
  );

  // A version manager's `node` is a shim that needs the real HOME.
  const node = Bun.spawnSync(["node", "-p", "process.execPath"], {
    timeout: COMMAND_TIMEOUT_MS,
  });

  fs.symlinkSync(node.stdout.toString().trim(), path.join(bin, "node"));
});

afterAll(() => {
  fs.rmSync(bin, { force: true, recursive: true });
});

interface Workspace {
  project: string;
  reports: string;
  run: (command: string, cwd?: string) => string;
  write: (dockerfile: string, directory?: string) => void;
}

const twice = (steps: () => void): void => {
  steps();
  steps();
};

const untrusted = (command: string): string =>
  command.replace("@latest .", "@latest . --no-config");

const COMMIT =
  "git init -q . && git add . && git -c user.name=t -c user.email=t@example.com commit -qm base";

// The environment is built from nothing, because a Git hook sets GIT_DIR and
// GIT_INDEX_FILE, which would point the test's `git` at this repository.
const withWorkspace = (
  makeDirectory: string,
  check: (workspace: Workspace) => void,
  tempName = "tmp"
): void => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-skill-"));
  const temp = path.join(root, tempName);
  const project = path.join(root, "project");
  const home = path.join(root, "home");

  for (const directory of [temp, project, home]) {
    fs.mkdirSync(directory);
  }

  const shell = (command: string, cwd = "."): string => {
    const { exitedDueToTimeout, stderr, stdout } = Bun.spawnSync(
      ["bash", "-c", command],
      {
        cwd: path.join(project, cwd),
        env: {
          HOME: home,
          NO_COLOR: "1",
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          TMPDIR: temp,
        },
        timeout: COMMAND_TIMEOUT_MS,
      }
    );

    if (exitedDueToTimeout === true) {
      throw new Error(`No end after ${COMMAND_TIMEOUT_MS} ms: ${command}`);
    }

    return `${stdout.toString()}${stderr.toString()}`.trim();
  };

  try {
    const reports = shell(makeDirectory);

    expect(fs.readdirSync(reports)).toEqual([]);
    expect(shell(makeDirectory)).not.toBe(reports);

    check({
      project,
      reports,
      run: (command, cwd) => shell(command.replaceAll("<tmp>", reports), cwd),
      write: (dockerfile, directory = ".") => {
        fs.mkdirSync(path.join(project, directory), { recursive: true });

        fs.writeFileSync(
          path.join(project, directory, "Dockerfile"),
          dockerfile
        );
      },
    });
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

describe("the docker-doctor skill's regression check", () => {
  test(
    "passes a change that adds no finding and fails one that does",
    () => {
      withWorkspace(doctor.directory, ({ run, write }) => {
        write(DOCKERFILE);
        run(doctor.before);
        write(AS_NODE);

        expect(run(doctor.after)).toBe("exit=0");

        write(RELATIVE_WORKDIR);

        expect(run(doctor.after)).toBe("exit=1");
      });
    },
    TIMEOUT_MS
  );

  test(
    "shows a finding that an ignore comment hid",
    () => {
      withWorkspace(doctor.directory, ({ run, write }) => {
        write(DOCKERFILE);
        run(doctor.before);
        run(doctor.after);

        expect(run(doctor.suppressed)).toBe("[]");

        write(HIDDEN);

        expect(run(doctor.after)).toBe("exit=0");
        expect(run(doctor.suppressed)).toContain("docker-doctor/no-root-user");
      });
    },
    TIMEOUT_MS
  );

  test.each([".", "services/api"])(
    "compares with the last commit after an edit, twice, from %s",
    (directory) => {
      withWorkspace(doctor.directory, ({ reports, run, write }) => {
        write(DOCKERFILE, directory);
        run(COMMIT);

        twice(() => {
          write(RELATIVE_WORKDIR, directory);

          expect(run(doctor.fromCommit, directory)).toBe("exit=0");
          expect(fs.readdirSync(reports)).not.toContain("base");
          expect(fs.readdirSync(reports)).not.toContain("base.tar");
          expect(run(doctor.after, directory)).toBe("exit=1");

          write(AS_NODE, directory);

          expect(run(doctor.after, directory)).toBe("exit=0");
        });
      });
    },
    TIMEOUT_MS
  );

  test.each([
    ["no repository", "true"],
    ["no commit", "git init -q ."],
  ])(
    "scans once without a first report when there is %s, twice",
    (_, setUp) => {
      withWorkspace(doctor.directory, ({ reports, run, write }) => {
        run(setUp);

        twice(() => {
          write(RELATIVE_WORKDIR);

          expect(run(doctor.fromCommit)).toContain(doctor.noCommit);
          expect(fs.readdirSync(reports)).toEqual([]);
          expect(run(doctor.plain)).toContain("docker-doctor/absolute-workdir");

          write(AS_NODE);

          expect(run(doctor.plain)).not.toContain(
            "docker-doctor/absolute-workdir"
          );
        });
      });
    },
    TIMEOUT_MS
  );

  // Each entry is work the agent did not do and the last commit does not hold.
  test.each<[string, string, Record<string, string>, Record<string, string>]>([
    [
      "an untracked .env",
      "exit=0",
      { "compose.yaml": "services:\n  db:\n    image: postgres:$PG_TAG\n" },
      { ".env": "PG_TAG=latest\n" },
    ],
    [
      "the user's own uncommitted edit",
      "exit=0",
      { "api/Dockerfile": DOCKERFILE },
      { "api/Dockerfile": RELATIVE_WORKDIR },
    ],
    [
      "a gitignored Dockerfile",
      "exit=0",
      { ".gitignore": "local/\n" },
      { "local/Dockerfile": RELATIVE_WORKDIR },
    ],
    [
      "an export-ignore Dockerfile",
      "exit=0",
      {
        ".gitattributes": "local export-ignore\n",
        "local/Dockerfile": RELATIVE_WORKDIR,
      },
      {},
    ],
    [
      "a config that imports from node_modules",
      doctor.badConfig,
      {
        ".gitignore": "node_modules/\n",
        "docker-doctor.config.mjs":
          'import rules from "shared-rules";\nexport default { rules };\n',
      },
      {
        "node_modules/shared-rules/index.js": "export default {};\n",
        "node_modules/shared-rules/package.json":
          '{ "name": "shared-rules", "type": "module", "main": "index.js" }\n',
      },
    ],
  ])(
    "counts %s as new, because the last commit cannot show it",
    (_, saved, committed, uncommitted) => {
      withWorkspace(doctor.directory, ({ project, run, write }) => {
        const add = (files: Record<string, string>): void => {
          for (const [file, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(project, file)), {
              recursive: true,
            });
            fs.writeFileSync(path.join(project, file), content);
          }
        };

        write(DOCKERFILE);
        add(committed);
        run(COMMIT);
        add(uncommitted);
        write(AS_NODE);

        expect(run(doctor.fromCommit)).toContain(saved);

        expect(run(doctor.after)).toContain("exit=1");

        expect(run(doctor.plain)).not.toContain(doctor.badConfig);
      });
    },
    TIMEOUT_MS
  );

  // Only words can hold this. The agent decides whose finding it is.
  test("tells the user about a finding the last commit could not show", () => {
    expect(skill).toContain(
      "A new finding in a file or line you did not edit may come from one of those. Unless your edit caused it, do not fix it or call it yours. Tell the user which findings those are and why they may be older."
    );
  });
});

test(
  "an improve-docker plan lists a finding as resolved only when it is fixed",
  () => {
    withWorkspace(planned.directory, ({ run, write }) => {
      write(DOCKERFILE);

      expect(run(planned.before)).toBe("exit=0");

      write(HIDDEN);

      expect(run(planned.after)).toBe("exit=0");
      expect(run(planned.resolved)).toBe("[]");

      write(RELATIVE_WORKDIR);

      expect(run(planned.after)).toBe("exit=1");

      write(AS_NODE);

      expect(run(planned.after)).toBe("exit=0");
      expect(run(planned.resolved)).toContain(
        "docker-doctor/no-root-user Dockerfile:1"
      );
    });
  },
  TIMEOUT_MS
);

test(
  "an improve-docker audit and its plans never run an untrusted config",
  () => {
    withWorkspace(recon.directory, ({ project, reports, run, write }) => {
      const ran = path.join(reports, "config-ran");

      write(DOCKERFILE);

      fs.writeFileSync(
        path.join(project, "docker-doctor.config.mjs"),
        `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(ran)}, "");\nexport default { rules: { "docker-doctor/absolute-workdir": "off" } };\n`
      );

      expect(run(untrusted(recon.scan))).toBe("exit=0");
      expect(run(untrusted(planned.before))).toBe("exit=0");

      write(RELATIVE_WORKDIR);

      expect(run(untrusted(planned.after))).toBe("exit=1");
      expect(fs.existsSync(ran)).toBe(false);

      run(recon.scan);

      expect(fs.existsSync(ran)).toBe(true);
    });
  },
  TIMEOUT_MS
);

test(
  "every command stays in its directory when the temp path has a space",
  () => {
    withWorkspace(
      doctor.directory,
      ({ project, reports, run, write }) => {
        // An unquoted `<tmp>/base` splits into this folder and a second path.
        const [beforeSpace = ""] = reports.split(" ");
        const kept = path.join(beforeSpace, "kept");

        expect(beforeSpace).not.toBe(reports);

        fs.mkdirSync(beforeSpace);
        fs.writeFileSync(kept, "");
        write(DOCKERFILE);
        run(COMMIT);

        for (const { after, before } of [
          { after: doctor.after, before: doctor.fromCommit },
          doctor,
          planned,
        ]) {
          write(DOCKERFILE);
          run(before);

          expect(fs.existsSync(kept)).toBe(true);

          write(AS_NODE);

          expect(run(after)).toBe("exit=0");
        }

        expect(run(doctor.suppressed)).toBe("[]");
        expect(run(planned.resolved)).toContain("docker-doctor/no-root-user");
        expect(run(recon.scan)).toBe("exit=0");
        expect(fs.readdirSync(reports).toSorted()).toEqual([
          "after.json",
          "baseline.json",
          "before.json",
        ]);
        expect(fs.readdirSync(beforeSpace)).toEqual(["kept"]);
        expect(fs.readdirSync(project).toSorted()).toEqual([
          ".git",
          "Dockerfile",
        ]);
      },
      "with space"
    );
  },
  TIMEOUT_MS
);

// Only words can hold this. The agent writes the plan.
test("improve-docker puts the template's check in every plan", () => {
  const [, writing = ""] = improve.split("## Phase 4");

  expect(plan).toContain("\n## Verify\n");
  expect(writing).toContain("Copy the template's Verify section whole");
  expect(writing).toContain("add `--no-config` to both of its scans");
  expect(writing).not.toContain("fill in only");
});
