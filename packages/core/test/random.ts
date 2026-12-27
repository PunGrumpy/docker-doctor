// A seeded generator of numbers from 0 up to 1, so a failure names the seed that
// repeats it. The first step is not handed out, because small seeds share it.
export const createRandom = (seed: number): (() => number) => {
  let state = (seed * 48_271) % 2_147_483_647;

  return () => {
    state = (state * 48_271) % 2_147_483_647;

    return state / 2_147_483_647;
  };
};
