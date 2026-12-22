import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { discoverProject } from "../src/project-info/discover";

// chmod 000 does not stop root, and Windows has no POSIX modes.
const canTestPermissions =
  process.platform !== "win32" && process.getuid?.() !== 0;

const withProject = async (
  setup: (root: string) => void,
  check: (dockerfiles: string[]) => void
): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-source-"));

  try {
    setup(root);
    const project = await discoverProject(root);
    check(project.dockerfiles);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

const sourceCases = [
  {
    content: "from pathlib import Path\n\nprint(Path.cwd())\n",
    name: "dockerfile.py",
    title: "a Python import",
  },
  {
    content: "# Build helpers\narg = 1\n",
    name: "dockerfile.py",
    title: "a variable named arg",
  },
  {
    content: 'TEMPLATE = """\\\nFROM python:3.12\nRUN cat <<EOF\n"""\n',
    name: "dockerfile.py",
    title: "a Python template after a line continuation",
  },
  {
    content: "package dockerfile\n\nfunc Parse() {}\n",
    name: "dockerfile.go",
    title: "a Go package clause",
  },
  {
    content:
      "export const template = `\nFROM node:22\nRUN cat <<EOF > /x\n`;\n",
    name: "dockerfile.ts",
    title: "a template string with an unclosed heredoc",
  },
  {
    content: 'import { expect, test } from "bun:test";\n',
    name: "dockerfile.test.ts",
    title: "a test file",
  },
  {
    content: "export declare const parse: (text: string) => string[];\n",
    name: "dockerfile.d.ts",
    title: "a type declaration",
  },
  {
    content:
      "---\ntitle: Dockerfile overview\n---\n\n```python\nfrom flask import Flask\n```\n\n```dockerfile\nFROM ubuntu:22.04\n```\n",
    name: "dockerfile.md",
    title: "Markdown with Dockerfile and Python examples",
  },
  {
    content: "# Dockerfile reference\n\nWrite one instruction per line.\n",
    name: "dockerfile.txt",
    title: "prose",
  },
  {
    content:
      "on: push\njobs:\n  image:\n    steps:\n      - run: |\n          env API_TOKEN=fakevalue1 make image\n",
    name: "dockerfile.yml",
    title: "a GitHub workflow",
  },
  {
    content:
      "--- a/Dockerfile\n+++ b/Dockerfile\n@@ -1,2 +1,2 @@\n FROM node:latest\n-USER root\n+USER node\n",
    name: "Dockerfile.patch",
    title: "a patch that quotes a Dockerfile",
  },
  {
    content: '{ "name": "Dockerfile", "patterns": [] }\n',
    name: "dockerfile.json",
    title: "a grammar",
  },
  {
    content: "FROM alpine\n\nThis page explains the image.\n",
    name: "Dockerfile.md",
    title: "prose below a FROM",
  },
  {
    content: "From scratch\n\nWe build the image in two steps.\n",
    name: "Dockerfile.txt",
    title: "prose below a line that reads as a FROM",
  },
  {
    content: "FROM alpine\n-----------\n\nThe smallest base.\n",
    name: "dockerfile.rst",
    title: "a heading that reads as a FROM",
  },
  {
    content:
      "FROM alpine\n\nThe smallest base.\nRun it with docker.\nAdd a user.\nCopy the files.\n",
    name: "Dockerfile.md",
    title: "prose whose lines start with keywords",
  },
  {
    content:
      "FROM alpine\n\nBuild the image with:\n\n$ docker build -t app .\n",
    name: "Dockerfile.md",
    title: "prose with a shell prompt",
  },
  {
    content: "FROM alpine\n\n{{< note >}}\nThe smallest base.\n",
    name: "Dockerfile.md",
    title: "prose with a tag of a template",
  },
  {
    content:
      "FROM alpine\n\nWrite a file like this:\n\nRUN cat <<EOF > /etc/motd\n",
    name: "Dockerfile.adoc",
    title: "prose with a heredoc that never closes",
  },
  {
    content: "FROM alpine\n\nอิมเมจนี้เล็กที่สุด\n",
    name: "Dockerfile.txt",
    title: "prose in Thai",
  },
];

const dockerfileCases = [
  {
    content:
      "# syntax=docker/dockerfile:1\n\n# Builds the API.\nFROM --platform=$BUILDPLATFORM golang:1.25 AS build\n",
    name: "Dockerfile.go",
    title: "a syntax directive and comments first",
  },
  {
    content: "ARG PYTHON_VERSION=3.13\nFROM python:$PYTHON_VERSION\n",
    name: "Dockerfile.py",
    title: "ARG first",
  },
  {
    content: "FROM eclipse-temurin:21\nCOPY app.jar /app.jar\n",
    name: "Dockerfile.java",
    title: "a plain FROM",
  },
  {
    content: "FROM \\\n  # the runtime\n  node:22 \\\n  AS web\n",
    name: "Dockerfile.js",
    title: "a FROM over several lines",
  },
  {
    content: "FROM node:22\nRUN cat <<EOF > /x\nnever closed\n",
    name: "Dockerfile.ts",
    title: "a broken heredoc after a valid FROM",
  },
  {
    content: "from pathlib import Path\nRUN cat <<EOF\n",
    name: "Dockerfile.dev",
    title: "broken content under a name that is not a source extension",
  },
  {
    content: "from pathlib import Path\nRUN cat <<EOF\n",
    name: "Dockerfile.web.prod",
    title: "broken content under a last extension that is not a source one",
  },
  {
    content: "FROM node:22\nCOPY . /app\n",
    name: "Dockerfile.node.js",
    title: "a FROM under a two-part extension",
  },
  {
    content: "FROM alpine:3.20\n",
    name: "Dockerfile.txt",
    title: "a FROM under a document extension",
  },
  {
    content: "# The CI image.\nFROM alpine:3.20\n",
    name: "Dockerfile.yml",
    title: "a FROM under a data extension",
  },
  {
    content: "FROM golang:1.25\nRN go build\n",
    name: "Dockerfile.go",
    title: "a misspelled keyword below a FROM",
  },
  {
    content: "FROM node:22\nRNU npm ci\n",
    name: "Dockerfile.txt",
    title: "nothing but a misspelled keyword below a FROM",
  },
  {
    content:
      "FROM node:22\nENV PORT=3000\nInstall the packages\nRUN npm ci\nUSER root\n",
    name: "Dockerfile.txt",
    title: "a comment that lost its #",
  },
  {
    content:
      "FROM node:22\nRUN apt-get install -y\n  curl\n  git\n  make\nUSER root\n",
    name: "Dockerfile.md",
    title: "a RUN that lost its backslashes",
  },
  {
    content: "From node:22\nRun npm ci\nUser root\n",
    name: "Dockerfile.txt",
    title: "keywords that start with one capital letter",
  },
  {
    content: "FROM node:22\nRUN cat <<EOF > /x\nnever closed\n",
    name: "Dockerfile.txt",
    title: "a broken heredoc under a document extension",
  },
  {
    content: "\\\nFROM node:22\nUSER root\n",
    name: "Dockerfile.js",
    title: "a lone backslash above the FROM",
  },
  {
    content: "FR\\\nOM node:22\nUSER root\n",
    name: "Dockerfile.go",
    title: "a FROM split over two lines",
  },
  {
    content: "\u0085FROM node:22\nUSER root\n",
    name: "Dockerfile.ts",
    title: "a next line character before the FROM",
  },
  {
    content: "FROM --platform=linux/arm64 -- node:22\nUSER root\n",
    name: "Dockerfile.py",
    title: "a -- before the image",
  },
  {
    content: "// syntax=example.com/frontend:1\nFROM node:22\nUSER root\n",
    name: "Dockerfile.conf",
    title: "a frontend named after //",
  },
  {
    content: "# syntax=example.com/frontend:1\nINCLUDE ./common\n",
    name: "Dockerfile.cs",
    title: "an instruction of another frontend first",
  },
];

const OTHER_EXTENSIONS =
  "bat cfg cmd conf diff env hcl ini json log mk nix patch ps1 rej snap sql tf toml vim xml yaml yml".split(
    " "
  );

describe("discoverProject with names like dockerfile.<ext>", () => {
  test.each(sourceCases)("skips $name with $title", async (file) => {
    await withProject(
      (root) => {
        fs.writeFileSync(path.join(root, file.name), file.content);
      },
      (dockerfiles) => {
        expect(dockerfiles).toEqual([]);
      }
    );
  });

  test.each(dockerfileCases)("keeps $name with $title", async (file) => {
    await withProject(
      (root) => {
        fs.writeFileSync(path.join(root, file.name), file.content);
      },
      (dockerfiles) => {
        expect(dockerfiles).toEqual([file.name]);
      }
    );
  });

  test.each(OTHER_EXTENSIONS)(
    "dockerfile.%s is a Dockerfile only when it starts like one",
    async (extension) => {
      const file = `dockerfile.${extension}`;

      await withProject(
        (root) => {
          fs.mkdirSync(path.join(root, "image"));
          fs.writeFileSync(
            path.join(root, "image", file),
            "FROM nginx:1.29\nUSER nginx\n"
          );
          fs.writeFileSync(
            path.join(root, file),
            "user nginx;\nworker_processes 1;\n"
          );
        },
        (dockerfiles) => {
          expect(dockerfiles).toEqual([`image/${file}`]);
        }
      );
    }
  );

  test.skipIf(!canTestPermissions)(
    "keeps an unreadable file so the scan reports it",
    async () => {
      await withProject(
        (root) => {
          fs.writeFileSync(path.join(root, "dockerfile.go"), "package x\n", {
            mode: 0o000,
          });
        },
        (dockerfiles) => {
          expect(dockerfiles).toEqual(["dockerfile.go"]);
        }
      );
    }
  );

  test.skipIf(process.platform === "win32")(
    "keeps a link so the scan can check where it points",
    async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "dd-outside-"));

      try {
        const target = path.join(outside, "secret.txt");
        fs.writeFileSync(target, "not a Dockerfile\n");

        await withProject(
          (root) => {
            fs.symlinkSync(target, path.join(root, "dockerfile.go"));
          },
          (dockerfiles) => {
            expect(dockerfiles).toEqual(["dockerfile.go"]);
          }
        );
      } finally {
        fs.rmSync(outside, { force: true, recursive: true });
      }
    }
  );
});
