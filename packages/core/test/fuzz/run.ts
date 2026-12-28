import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { readWholeNumber } from "./arguments";
import { runHarness } from "./harness";

// Usage: bun test/fuzz/run.ts [seed] [inputs] [directory]
// Each fault gets a folder with its shrunk file and the seed that found it.
const [seed = "1", inputsText = "10000", root = "fuzz-faults", isChild] =
  process.argv.slice(2);

const inputs = readWholeNumber(inputsText);

const directory = path.join(root, seed);
const current = path.join(directory, "current.json");

// A scan that takes longer than this for one input hangs.
const MS_PER_INPUT = 200;
const GRACE_MS = 60_000;
const budgetMs = inputs * MS_PER_INPUT;

const FILE_NAMES = { compose: "compose.yaml", dockerfile: "Dockerfile" };

const search = (): void => {
  const report = runHarness({
    budgetMs,
    maxInputs: inputs,
    onInput: (input) => {
      writeFileSync(current, JSON.stringify(input));
    },
    seed: readWholeNumber(seed),
  });

  for (const { detail, input, signature } of report.found) {
    const folder = path.join(directory, signature.replaceAll(/[^\w-]+/gu, "-"));

    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, FILE_NAMES[input.kind]), input.content);
    writeFileSync(
      path.join(folder, "fault.json"),
      `${JSON.stringify({ detail, input, seed: Number(seed), signature }, null, 2)}\n`
    );
    console.log(`${signature}: ${detail}`);
  }

  console.log(
    `seed ${seed}: ${report.inputs} inputs, ${report.found.length} faults`
  );
  process.exitCode = report.found.length > 0 ? 1 : 0;
};

// A scan that never ends blocks its own process, so another one keeps the time
// and names the input.
const watch = (): void => {
  rmSync(directory, { force: true, recursive: true });
  mkdirSync(directory, { recursive: true });

  const { signal, status } = spawnSync(
    process.execPath,
    [import.meta.path, seed, inputsText, root, "child"],
    { killSignal: "SIGKILL", stdio: "inherit", timeout: budgetMs + GRACE_MS }
  );

  if (signal === null) {
    rmSync(current, { force: true });
  } else {
    console.error(`The scan hangs on ${readFileSync(current, "utf-8")}`);
  }

  process.exitCode = status ?? 1;
};

if (isChild === undefined) {
  watch();
} else {
  search();
}
