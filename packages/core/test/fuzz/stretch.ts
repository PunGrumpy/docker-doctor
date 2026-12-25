import { SLOW_MS } from "./oracle";
import type { Random } from "./random";
import type { FuzzInput } from "./scan";
import { scan } from "./scan";

const MAX_LENGTH = 32_000;
const FIRST_COUNT = 8;
const LONG_STEP = 1.5;

// A scan that takes this much longer after one step grows exponentially, and
// after another long step it would never end.
const STEEP_GROWTH = 5;
const SHORT_STEP = 1.1;

// A line, or a word with the blanks before it.
const SPLITTERS = [/(?<=\n)/u, /(?<=\S)(?=\s)/u];

/**
 * Repeats one part of the file more and more often, until the scan is slow or
 * crashes. Null when it stays fast or is refused.
 */
export const stretch = (
  { content, kind }: FuzzInput,
  random: Random,
  onInput?: (input: FuzzInput) => void
): FuzzInput | null => {
  const units = content.split(random.pick(SPLITTERS));
  const at = random.below(units.length);
  const unit = units[at] ?? "";

  if (unit === "") {
    return null;
  }

  let previousMs = Number.POSITIVE_INFINITY;
  let count = FIRST_COUNT;

  while (unit.length * count < MAX_LENGTH) {
    const stretched: FuzzInput = {
      content: units.with(at, unit.repeat(count)).join(""),
      kind,
    };

    onInput?.(stretched);

    const start = process.cpuUsage();
    const outcome = scan(stretched);
    const { system, user } = process.cpuUsage(start);
    const tookMs = (system + user) / 1000;

    if (tookMs > SLOW_MS || outcome.kind === "crash") {
      return stretched;
    }

    if (outcome.kind === "refused") {
      return null;
    }

    const isSteep = tookMs / previousMs > STEEP_GROWTH;

    count = Math.ceil(count * (isSteep ? SHORT_STEP : LONG_STEP));
    previousMs = tookMs;
  }

  return null;
};
