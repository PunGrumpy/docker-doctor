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

const read = (file: string): string =>
  fs.readFileSync(path.join(ROOT, file), "utf-8");

const only = (text: string, pattern: RegExp): string => {
  const found = [...text.matchAll(pattern)];

  expect(found).toHaveLength(1);

  return found[0]?.groups?.command ?? "";
};

const skill = read("skills/docker-doctor/SKILL.md");
const plan = read("skills/improve-docker/references/plan-template.md");

const doctor = {
  after: only(skill, /^(?<command>npx .*--baseline.*)$/gmu),
  before: only(skill, /^(?<command>npx .*before\.json) .*BEFORE editing/gmu),
  fromCommit: only(skill, /^(?<command>mkdir <tmp>.*)$/gmu),
  suppressed: only(skill, /^(?<command>node -e .*)$/gmu),
};

const planned = {
  after: only(plan, /^- \[ \] `(?<command>npx [^`]*--baseline[^`]*)`/gmu),
  before: only(plan, /save a report: `(?<command>npx [^`]*)`/gu),
  resolved: only(plan, /^- \[ \] `(?<command>node -e [^`]*)`/gmu),
};

const DOCKERFILE = `FROM node:22-slim
WORKDIR /app
COPY . .
RUN npm ci
CMD ["node", "server.js"]
`;

const AS_NODE = DOCKERFILE.replace("CMD", "USER node\nCMD");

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
  const node = Bun.spawnSync(["node", "-p", "process.execPath"]);

  fs.symlinkSync(node.stdout.toString().trim(), path.join(bin, "node"));
});

afterAll(() => {
  fs.rmSync(bin, { force: true, recursive: true });
});

interface Workspace {
  run: (command: string, cwd?: string) => string;
  write: (dockerfile: string, directory?: string) => void;
}

// The environment is built from nothing, because a Git hook sets GIT_DIR and
// GIT_INDEX_FILE, which would point the test's `git` at this repository.
const withWorkspace = (check: (workspace: Workspace) => void): void => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-skill-"));
  const project = path.join(temp, "project");
  const reports = path.join(temp, "reports");
  const home = path.join(temp, "home");

  for (const directory of [project, reports, home]) {
    fs.mkdirSync(directory);
  }

  try {
    check({
      run: (command, cwd = ".") => {
        const { stderr, stdout } = Bun.spawnSync(
          ["bash", "-c", command.replaceAll("<tmp>", reports)],
          {
            cwd: path.join(project, cwd),
            env: {
              HOME: home,
              NO_COLOR: "1",
              PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
            },
          }
        );

        return `${stdout.toString()}${stderr.toString()}`.trim();
      },
      write: (dockerfile, directory = ".") => {
        fs.mkdirSync(path.join(project, directory), { recursive: true });

        fs.writeFileSync(
          path.join(project, directory, "Dockerfile"),
          dockerfile
        );
      },
    });
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
};

describe("the docker-doctor skill's regression check", () => {
  test(
    "passes a change that adds no finding and fails one that does",
    () => {
      withWorkspace(({ run, write }) => {
        write(DOCKERFILE);
        run(doctor.before);
        write(AS_NODE);

        expect(run(doctor.after)).toBe("exit=0");

        write(DOCKERFILE.replace("WORKDIR /app", "WORKDIR app"));

        expect(run(doctor.after)).toBe("exit=1");
      });
    },
    TIMEOUT_MS
  );

  test(
    "shows a finding that an ignore comment hid",
    () => {
      withWorkspace(({ run, write }) => {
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
    "compares with the last commit after an edit, from %s",
    (directory) => {
      withWorkspace(({ run, write }) => {
        write(DOCKERFILE, directory);

        run(
          "git init -q . && git add . && git -c user.name=t -c user.email=t@example.com commit -qm base"
        );

        write(DOCKERFILE.replace("WORKDIR /app", "WORKDIR app"), directory);
        run(doctor.fromCommit, directory);

        expect(run(doctor.after, directory)).toBe("exit=1");

        write(AS_NODE, directory);

        expect(run(doctor.after, directory)).toBe("exit=0");
      });
    },
    TIMEOUT_MS
  );
});

test(
  "an improve-docker plan lists a finding as resolved only when it is fixed",
  () => {
    withWorkspace(({ run, write }) => {
      write(DOCKERFILE);

      expect(run(planned.before)).toBe("exit=0");

      write(HIDDEN);

      expect(run(planned.after)).toBe("exit=0");
      expect(run(planned.resolved)).toBe("[]");

      write(AS_NODE);

      expect(run(planned.after)).toBe("exit=0");
      expect(run(planned.resolved)).toContain(
        "docker-doctor/no-root-user Dockerfile:1"
      );
    });
  },
  TIMEOUT_MS
);
