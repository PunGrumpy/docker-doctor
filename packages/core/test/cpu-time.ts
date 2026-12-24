/**
 * The processor time that a piece of work takes. The clock on the wall also
 * counts what the other jobs of a busy machine take.
 */
export const cpuMilliseconds = (work: () => void): number => {
  const before = process.cpuUsage();

  work();

  const { system, user } = process.cpuUsage(before);

  return (system + user) / 1000;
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
