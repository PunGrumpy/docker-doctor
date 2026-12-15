import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { orderLayers } from "../src/rules/performance";

const installLines = (copy: string, install: string): (number | undefined)[] =>
  orderLayers
    .check(
      parseDockerfile(
        `FROM scratch\nCOPY ${copy}\nRUN ${install}\nCOPY src/ ./`
      ),
      "Dockerfile"
    )
    .map((diagnostic) => diagnostic.line);

describe("order-layers: dependency manifests under src/", () => {
  test.each([
    { copy: "src/package.json src/package-lock.json ./", install: "npm ci" },
    { copy: "./src/package.json ./", install: "npm install" },
    { copy: "src/package*.json ./", install: "npm ci" },
    { copy: '["src/package.json", "./"]', install: "npm ci" },
    { copy: "src/api/package.json ./", install: "npm install" },
    { copy: "src/npm-shrinkwrap.json ./", install: "npm ci" },
    { copy: "src/package.json src/yarn.lock* ./", install: "yarn install" },
    { copy: "src/pnpm-lock.yaml ./", install: "pnpm install" },
    { copy: "src/bun.lock src/bun.lockb ./", install: "bun install" },
    {
      copy: "src/requirements.txt ./",
      install: "pip install -r requirements.txt",
    },
    {
      copy: "src/requirements*.txt ./",
      install: "pip install -r requirements-dev.txt",
    },
    { copy: "src/pyproject.toml ./", install: "pip install ." },
    { copy: "src/setup.py src/setup.cfg ./", install: "pip install ." },
    { copy: "src/Cargo.toml src/Cargo.lock ./", install: "cargo fetch" },
  ])("COPY $copy before RUN $install is silent", ({ copy, install }) => {
    expect(installLines(copy, install)).toEqual([]);
  });

  test.each([
    "src/ ./",
    "src/. ./",
    "src/* ./",
    "src/app ./",
    "src/index.js ./",
    "src/package.json/ ./",
    "src/package.json.js ./",
    "src/package.json src/lib ./",
  ])("COPY %s before RUN npm ci is reported", (copy) => {
    expect(installLines(copy, "npm ci")).toEqual([3]);
  });
});
