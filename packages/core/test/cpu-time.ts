/**
 * The processor time that this process has taken so far, in milliseconds. The
 * clock on the wall also counts what the other jobs of a busy machine take.
 */
export const cpuNow = (): number => {
  const { system, user } = process.cpuUsage();

  return (system + user) / 1000;
};

/** The processor time that a piece of work takes. */
export const cpuMilliseconds = (work: () => void): number => {
  const start = cpuNow();

  work();

  return cpuNow() - start;
};

/**
 * The least of three runs. The first one also compiles the patterns. A run below
 * `enough` is the last.
 */
export const leastCpuMilliseconds = (work: () => void, enough = 0): number => {
  let least = cpuMilliseconds(work);

  for (let run = 2; run <= 3 && least >= enough; run += 1) {
    least = Math.min(least, cpuMilliseconds(work));
  }

  return least;
};
