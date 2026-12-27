const MODULUS = 2_147_483_647;
const MULTIPLIER = 48_271;
const WARM_UP = 8;

// A prime, so the indexes of one seed do not run into those of the next.
const SEED_STEP = 1_000_003;

export interface Random {
  /** An integer from 0 up to, not including, `limit`. */
  below: (limit: number) => number;
  chance: (probability: number) => boolean;
  pick: <T>(items: readonly T[]) => T;
}

/** The same numbers for the same seed and index (Park and Miller's generator). */
export const createRandom = (seed: number, index: number): Random => {
  const mixed =
    Math.abs(seed % MODULUS) * SEED_STEP + Math.abs(index % MODULUS);

  let state = (mixed % (MODULUS - 1)) + 1;

  const draw = (): number => {
    state = (state * MULTIPLIER) % MODULUS;

    return state / MODULUS;
  };

  for (let step = 0; step < WARM_UP; step += 1) {
    draw();
  }

  const below = (limit: number): number => Math.floor(draw() * limit);

  return {
    below,
    chance: (probability) => draw() < probability,
    pick: (items) => items[below(items.length)],
  };
};
