import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse } from "yaml";

import { scaffoldActionWorkflow } from "../src/workflow-scaffold";

const ACTION_REF = "PunGrumpy/docker-doctor@v1";
const WORKFLOW_PATH = ".github/workflows/docker-doctor.yml";
const EXISTING_CONTENT = "# my customized workflow\n";

const makeProject = (options: { withWorkflow: boolean }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-scaffold-"));

  if (options.withWorkflow) {
    fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(root, WORKFLOW_PATH), EXISTING_CONTENT);
  }

  return {
    cleanup: () => {
      fs.rmSync(root, { force: true, recursive: true });
    },
    read: () => fs.readFileSync(path.join(root, WORKFLOW_PATH), "utf-8"),
    root,
  };
};

const neverCalled = () => {
  throw new Error("confirmOverwrite must not be called when no file exists");
};

describe("scaffoldActionWorkflow", () => {
  test("creates the workflow under the scanned root, not the cwd", async () => {
    const { root, read, cleanup } = makeProject({ withWorkflow: false });
    // Snapshot, don't assert absence — the repo root legitimately owns
    // .github/workflows/docker-doctor.yml when the runner starts there.
    const cwdWorkflow = path.join(process.cwd(), WORKFLOW_PATH);

    const cwdWorkflowBefore = fs.existsSync(cwdWorkflow)
      ? fs.readFileSync(cwdWorkflow, "utf-8")
      : null;

    try {
      const status = await scaffoldActionWorkflow({
        actionRef: ACTION_REF,
        confirmOverwrite: neverCalled,
        rootDir: root,
      });

      expect(status).toBe("created");
      expect(read()).toContain("name: Docker Doctor");
      expect(read()).toContain(`uses: ${ACTION_REF}`);
      expect(read()).toContain("statuses: write");
      expect(read()).toContain("uses: actions/checkout@v7");

      const cwdWorkflowAfter = fs.existsSync(cwdWorkflow)
        ? fs.readFileSync(cwdWorkflow, "utf-8")
        : null;

      expect(cwdWorkflowAfter).toBe(cwdWorkflowBefore);
    } finally {
      cleanup();
    }
  });

  test("a scan of a repository subdirectory writes the workflow at the repository root", async () => {
    const { root, read, cleanup } = makeProject({ withWorkflow: false });
    const scanned = path.join(root, "services", "api");

    try {
      fs.mkdirSync(path.join(root, ".git"));
      fs.mkdirSync(scanned, { recursive: true });

      const status = await scaffoldActionWorkflow({
        actionRef: ACTION_REF,
        confirmOverwrite: neverCalled,
        rootDir: scanned,
      });

      expect(status).toBe("created");
      expect(read()).toContain(
        `      - uses: ${ACTION_REF}\n        with:\n          directory: "services/api"\n`
      );
      expect(fs.existsSync(path.join(scanned, ".github"))).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("a scan of the repository root passes no directory input", async () => {
    const { root, read, cleanup } = makeProject({ withWorkflow: false });

    try {
      fs.mkdirSync(path.join(root, ".git"));

      await scaffoldActionWorkflow({
        actionRef: ACTION_REF,
        confirmOverwrite: neverCalled,
        rootDir: root,
      });

      expect(read()).not.toContain("directory:");
      expect(read().endsWith(`      - uses: ${ACTION_REF}\n`)).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("the checkout does not keep the job token for the steps after it", async () => {
    const { root, read, cleanup } = makeProject({ withWorkflow: false });
    const scanned = path.join(root, "services", "api");

    try {
      fs.mkdirSync(path.join(root, ".git"));
      fs.mkdirSync(scanned, { recursive: true });

      await scaffoldActionWorkflow({
        actionRef: ACTION_REF,
        confirmOverwrite: neverCalled,
        rootDir: scanned,
      });

      const workflow: unknown = parse(read());

      expect(workflow).toMatchObject({
        jobs: {
          "docker-doctor": {
            steps: [
              {
                uses: "actions/checkout@v7",
                with: { "persist-credentials": false },
              },
              { uses: ACTION_REF, with: { directory: "services/api" } },
            ],
          },
        },
      });
    } finally {
      cleanup();
    }
  });

  test("a new push cancels the run still going for the same pull request", async () => {
    const { root, read, cleanup } = makeProject({ withWorkflow: false });

    try {
      await scaffoldActionWorkflow({
        actionRef: ACTION_REF,
        confirmOverwrite: neverCalled,
        rootDir: root,
      });

      expect(read()).toContain(
        `concurrency:\n  group: docker-doctor-\${{ github.event.pull_request.number || github.ref }}\n  cancel-in-progress: true\n`
      );
    } finally {
      cleanup();
    }
  });

  test("keeps an existing workflow when the overwrite is declined", async () => {
    const { root, read, cleanup } = makeProject({ withWorkflow: true });

    try {
      const status = await scaffoldActionWorkflow({
        actionRef: ACTION_REF,
        confirmOverwrite: async () => await Promise.resolve(false),
        rootDir: root,
      });

      expect(status).toBe("kept");
      expect(read()).toBe(EXISTING_CONTENT);
    } finally {
      cleanup();
    }
  });

  test("replaces an existing workflow only when the overwrite is confirmed", async () => {
    const { root, read, cleanup } = makeProject({ withWorkflow: true });

    try {
      const status = await scaffoldActionWorkflow({
        actionRef: ACTION_REF,
        confirmOverwrite: async () => await Promise.resolve(true),
        rootDir: root,
      });

      expect(status).toBe("updated");
      expect(read()).toContain("name: Docker Doctor");
      expect(read()).not.toContain("my customized workflow");
    } finally {
      cleanup();
    }
  });
});
