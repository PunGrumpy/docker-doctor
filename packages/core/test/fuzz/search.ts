import { readWholeNumber } from "./arguments";
import { createRandom } from "./random";
import { SEARCHES } from "./searches";

// Usage: bun test/fuzz/search.ts <name> [seed] [inputs]
// Each kind of fault is printed once, with the index that gives it again.
const [name = "", seedText = "1", inputsText = "10000"] = process.argv.slice(2);
const search = new Map(Object.entries(SEARCHES)).get(name);

if (search === undefined) {
  throw new Error(`Name one of ${Object.keys(SEARCHES).join(", ")}`);
}

const seed = readWholeNumber(seedText);
const inputs = readWholeNumber(inputsText);
const start = performance.now();
const faults = new Map<string, number>();

for (let index = 0; index < inputs; index += 1) {
  for (const { detail, signature } of search(createRandom(seed, index))) {
    if (!faults.has(signature)) {
      console.log(`${signature}, seed ${seed}, index ${index}\n${detail}`);
    }

    faults.set(signature, (faults.get(signature) ?? 0) + 1);
  }
}

const seconds = Math.round((performance.now() - start) / 1000);

console.log(
  `${name}: seed ${seed}, ${inputs} inputs, ${faults.size} faults, ${seconds} s`
);

process.exitCode = faults.size > 0 ? 1 : 0;
