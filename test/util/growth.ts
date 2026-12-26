import assert from "node:assert/strict";

/** Characters of the shorter text; the longer one has {@link TIMES} as many. */
const LENGTH = 25_000;
const TIMES = 4;
/** In proportion is 4 and with the square is 16; what lies between is noise. */
const MAX_GROWTH = 9;
/**
 * The least that a short time counts for, in milliseconds. On some systems
 * the processor time moves in steps of about this length, so a time near zero
 * says nothing about how much longer another one is.
 */
const STEP = 16;
const HOPELESS = 5_000;

/** The least processor time of three runs in milliseconds: other programs on the machine do not count. */
function cpuTime(run: () => unknown): number {
  let least = Infinity;
  for (let i = 0; i < 3 && least > 1; i += 1) {
    const before = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(before);
    least = Math.min(least, (user + system) / 1000);
    if (least > HOPELESS) break;
  }
  return least;
}

/**
 * Asserts that `read` takes time in proportion to the length of its text.
 * For each of `units` it is timed on two texts of that unit repeated, one
 * four times as long as the other. For every function that reads text from a
 * pull request, an agent, a check or a code host. `timeOf` is replaced only by
 * its own test, which must not depend on how busy the machine is.
 */
export function assertLinear(
  read: (text: string) => unknown,
  units: readonly string[],
  length = LENGTH,
  timeOf: (run: () => unknown) => number = cpuTime,
): void {
  for (const unit of units) {
    const time = (chars: number): number => {
      const text = unit.repeat(Math.ceil(chars / unit.length));
      return timeOf(() => read(text));
    };
    let last = "";
    const grows = (): boolean => {
      const short = time(length);
      const long = short > HOPELESS ? Infinity : time(length * TIMES);
      last = `${short.toFixed(1)} ms, then ${long.toFixed(1)} ms`;
      return long > MAX_GROWTH * Math.max(short, STEP);
    };
    // Measured again before it counts: a pause of the runtime can hit one side.
    assert.ok(!grows() || !grows(), `${JSON.stringify(unit)}: ${last}`);
  }
}
