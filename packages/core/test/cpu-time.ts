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

/** The least of three runs. The first one also compiles the patterns. */
export const leastCpuMilliseconds = (work: () => void): number =>
  Math.min(...Array.from({ length: 3 }, () => cpuMilliseconds(work)));
