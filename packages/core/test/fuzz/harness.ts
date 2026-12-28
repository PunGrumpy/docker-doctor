import { SEEDS } from "./corpus";
import type { Mutant } from "./mutate";
import { mutantAt } from "./mutate";
import type { Violation } from "./oracle";
import { checkInput, checkLeaks } from "./oracle";
import { createRandom } from "./random";
import type { FuzzInput } from "./scan";
import { scan } from "./scan";
import { secretFileAt } from "./secret-lines";
import { shrink } from "./shrink";
import { stretch } from "./stretch";

export interface Found {
  signature: string;
  detail: string;
  foundAtMs: number;
  /** The smallest that shows it. */
  input: FuzzInput;
}

export interface RunReport {
  inputs: number;
  found: Found[];
}

export interface HarnessOptions {
  seed: number;
  budgetMs: number;
  maxInputs?: number;
  /** Names what is wrong with an input. */
  inspect?: (input: FuzzInput) => Violation[];
  /** Names what is wrong with a file that holds a secret in an odd line. */
  inspectSecret?: (input: FuzzInput, spelling: string) => Violation[];
  /** Sees each input before its scan, which may never end. */
  onInput?: (input: FuzzInput) => void;
}

// What the scan did, in a few features that are cheap to compare. Null when no
// scan took place: mutants of a refused file are refused too.
const featuresOf = (input: FuzzInput): string[] | null => {
  const outcome = scan(input);

  if (outcome.kind !== "scan") {
    return null;
  }

  const { findings, suppressed, warnings } = outcome.scan;
  const rules = new Set(findings.map(({ rule }) => rule));

  return [
    [...rules].toSorted().join(" "),
    ...suppressed.map(({ rule }) => `ignored ${rule}`),
    ...warnings,
  ];
};

/** A corpus that takes in each mutant which makes the scan do a new thing. */
const createGrowingCorpus = () => {
  const corpus = {
    compose: [...SEEDS.compose],
    dockerfile: [...SEEDS.dockerfile],
  };

  const seen = new Set<string>();

  return {
    corpus,
    learn: ({ input, template }: Mutant): void => {
      const fresh = (featuresOf(input) ?? []).filter(
        (feature) => !seen.has(feature)
      );

      for (const feature of fresh) {
        seen.add(feature);
      }

      if (fresh.length > 0) {
        corpus[input.kind].push(template);
      }
    },
  };
};

// The rest of the time is for shrinking what the last inputs show.
const SEARCH_SHARE = 0.95;
const SHRINK_MS = 5000;
const INPUTS_PER_STRETCH = 100;

// An index no input of a run reaches.
const STRETCH_INDEX = 2 ** 30;

export const runHarness = ({
  seed,
  budgetMs,
  maxInputs = Number.POSITIVE_INFINITY,
  inspect = checkInput,
  inspectSecret = checkLeaks,
  onInput,
}: HarnessOptions): RunReport => {
  const start = performance.now();
  const elapsed = (): number => performance.now() - start;
  const { corpus, learn } = createGrowingCorpus();
  const found = new Map<string, Found>();
  const stretchRandom = createRandom(seed, STRETCH_INDEX);
  let inputs = 0;

  // Shrink steps come here too. A small file may show a fault that a larger
  // one hid, or a smaller case of a fault found before.
  const check = (
    input: FuzzInput,
    look: (input: FuzzInput) => Violation[] = inspect
  ): Set<string> => {
    onInput?.(input);

    const violations = look(input);

    for (const violation of violations) {
      const known = found.get(violation.signature);

      if (
        known === undefined ||
        input.content.length < known.input.content.length
      ) {
        found.set(violation.signature, {
          ...violation,
          foundAtMs: known?.foundAtMs ?? elapsed(),
          input,
        });
      }
    }

    return new Set(violations.map(({ signature }) => signature));
  };

  const shrinkNew = (known: ReadonlySet<string>): void => {
    // The map grows in this loop when a shrink step shows another fault.
    for (const [signature, { input }] of found) {
      if (!known.has(signature)) {
        const deadline = Math.min(budgetMs, elapsed() + SHRINK_MS);

        shrink(
          input,
          (candidate) => elapsed() < deadline && check(candidate).has(signature)
        );
      }
    }
  };

  while (inputs < maxInputs && elapsed() < budgetMs * SEARCH_SHARE) {
    const mutant = mutantAt(seed, inputs, corpus);
    const secret = secretFileAt(seed, inputs);

    // These files are small as they are, and a smaller one may hold no secret.
    check(secret.input, (input) => inspectSecret(input, secret.spelling));

    const known = new Set(found.keys());

    inputs += 1;
    check(mutant.input);
    learn(mutant);

    if (inputs % INPUTS_PER_STRETCH === 0) {
      const stretched = stretch(mutant.input, stretchRandom, onInput);

      if (stretched !== null) {
        check(stretched);
      }
    }

    shrinkNew(known);
  }

  return { found: [...found.values()], inputs };
};
