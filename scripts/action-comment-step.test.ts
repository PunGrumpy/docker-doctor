import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

// Runs the github-script of action.yml's comment step against stand-ins for
// the GitHub client, so the tests can assert which comment the step writes
// without a GitHub runner.
const ACTION_FILE = path.join(import.meta.dir, "..", "action.yml");
const SCRIPT_INDENT = "          ";
const MARKER = "<!-- docker-doctor:summary -->";
const API_MARKER = "<!-- docker-doctor:summary:services/api -->";
const BOT = "github-actions[bot]";
const PER_PAGE_DEFAULT = 30;

// The block scalar under `script: |` of the step named "Comment on pull
// request".
const commentStepScript = (): string => {
  const lines = fs.readFileSync(ACTION_FILE, "utf-8").split("\n");
  const step = lines.indexOf("    - name: Comment on pull request");
  const start = lines.indexOf("        script: |", step);

  if (step === -1 || start === -1) {
    throw new Error("action.yml has no comment step script");
  }

  const body: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (line !== "" && !line.startsWith(SCRIPT_INDENT)) {
      break;
    }

    body.push(line.slice(SCRIPT_INDENT.length));
  }

  return body.join("\n");
};

interface Comment {
  body: string;
  id: number;
  user: { login: string; type: string };
}

interface ListParams {
  issue_number: number;
  owner: string;
  page?: number;
  per_page?: number;
  repo: string;
}

interface CreateParams {
  body: string;
  issue_number: number;
  owner: string;
  repo: string;
}

interface UpdateParams {
  body: string;
  comment_id: number;
  owner: string;
  repo: string;
}

type StepScript = (...args: object[]) => Promise<void>;

const isStepScript = (value: unknown): value is StepScript =>
  typeof value === "function";

// github-script runs the step as the body of an async function with these
// parameters.
const compileStep = (script: string): StepScript => {
  const AsyncFunction = (async () => {
    // An empty async function only lends its constructor.
  }).constructor;

  const step: unknown = Reflect.construct(AsyncFunction, [
    "github",
    "context",
    "core",
    "require",
    "process",
    script,
  ]);

  if (!isStepScript(step)) {
    throw new Error("the comment step did not compile to a function");
  }

  return step;
};

const comment = (id: number, login: string, body: string): Comment => ({
  body,
  id,
  user: { login, type: login === BOT ? "Bot" : "User" },
});

// A stand-in for the client github-script passes in. listComments serves one
// page at a time, the way the REST API does, and paginate walks the pages.
const fakeGithub = (comments: Comment[], failure?: Error) => {
  const created: CreateParams[] = [];
  const updated: UpdateParams[] = [];

  const listComments = async ({
    page = 1,
    per_page = PER_PAGE_DEFAULT,
  }: ListParams) => {
    if (failure) {
      throw failure;
    }

    const data = await Promise.resolve(
      comments.slice((page - 1) * per_page, page * per_page)
    );

    return { data };
  };

  const paginate = async (
    method: typeof listComments,
    params: ListParams,
    page = 1
  ): Promise<Comment[]> => {
    const { data } = await method({ ...params, page });

    if (data.length < (params.per_page ?? PER_PAGE_DEFAULT)) {
      return data;
    }

    return [...data, ...(await paginate(method, params, page + 1))];
  };

  const github = {
    paginate,
    rest: {
      issues: {
        createComment: async (params: CreateParams) => {
          created.push(params);

          return { data: await Promise.resolve({}) };
        },
        listComments,
        updateComment: async (params: UpdateParams) => {
          updated.push(params);

          return { data: await Promise.resolve({}) };
        },
      },
    },
  };

  return { created, github, updated };
};

const runCommentStep = async (
  comments: Comment[],
  failure?: Error,
  marker = MARKER
) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-comment-"));
  const commentFile = path.join(temp, "docker-doctor-comment.md");
  fs.writeFileSync(commentFile, `${marker}\nNew summary`);

  const { created, github, updated } = fakeGithub(comments, failure);
  const warnings: string[] = [];
  const core = { warning: (message: string) => warnings.push(message) };
  const context = { issue: { number: 7 }, repo: { owner: "o", repo: "r" } };
  const stepProcess = { env: { DOCTOR_COMMENT_FILE: commentFile } };

  try {
    const step = compileStep(commentStepScript());

    await step(
      github,
      context,
      core,
      createRequire(import.meta.url),
      stepProcess
    );
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }

  return { created, updated, warnings };
};

const others = (count: number): Comment[] =>
  Array.from({ length: count }, (_, index) =>
    comment(index + 1, "someone", `Comment ${index + 1}`)
  );

describe("action.yml comment step", () => {
  test("updates the marker comment the action wrote", async () => {
    const { created, updated } = await runCommentStep([
      comment(1, "someone", "Looks good"),
      comment(2, BOT, `${MARKER}\nOld summary`),
    ]);

    expect(updated).toEqual([
      { body: `${MARKER}\nNew summary`, comment_id: 2, owner: "o", repo: "r" },
    ]);
    expect(created).toEqual([]);
  });

  test("posts a new comment when only another user's comment has the marker", async () => {
    const { created, updated } = await runCommentStep([
      comment(1, "someone", `${MARKER}\nFake clean result`),
    ]);

    expect(updated).toEqual([]);
    expect(created).toEqual([
      {
        body: `${MARKER}\nNew summary`,
        issue_number: 7,
        owner: "o",
        repo: "r",
      },
    ]);
  });

  test("skips another user's marker comment that comes first", async () => {
    const { created, updated } = await runCommentStep([
      comment(1, "someone", `${MARKER}\nFake clean result`),
      comment(2, BOT, `${MARKER}\nOld summary`),
    ]);

    expect(updated.map((call) => call.comment_id)).toEqual([2]);
    expect(created).toEqual([]);
  });

  test("finds its comment past the first page of comments", async () => {
    const { created, updated } = await runCommentStep([
      ...others(149),
      comment(150, BOT, `${MARKER}\nOld summary`),
    ]);

    expect(updated.map((call) => call.comment_id)).toEqual([150]);
    expect(created).toEqual([]);
  });

  test("posts one comment when there is no marker comment", async () => {
    const { created, updated } = await runCommentStep(others(3));

    expect(updated).toEqual([]);
    expect(created).toHaveLength(1);
  });

  test("warns and carries on when the API refuses", async () => {
    const { created, updated, warnings } = await runCommentStep(
      [],
      new Error("Resource not accessible by integration")
    );

    expect(created).toEqual([]);
    expect(updated).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Resource not accessible by integration");
  });

  test("a subdirectory's run leaves the root's comment alone", async () => {
    const { created, updated } = await runCommentStep(
      [comment(1, BOT, `${MARKER}\nRoot summary`)],
      undefined,
      API_MARKER
    );

    expect(updated).toEqual([]);
    expect(created.map((call) => call.body)).toEqual([
      `${API_MARKER}\nNew summary`,
    ]);
  });

  test("each directory updates only its own comment", async () => {
    const { created, updated } = await runCommentStep(
      [
        comment(1, BOT, `${MARKER}\nRoot summary`),
        comment(2, BOT, `${API_MARKER}\nOld summary`),
      ],
      undefined,
      API_MARKER
    );

    expect(updated.map((call) => call.comment_id)).toEqual([2]);
    expect(created).toEqual([]);
  });
});
