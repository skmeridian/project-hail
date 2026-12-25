/**
 * Counts the tests a test runner says it executed, from its output.
 *
 * Exit code 0 does not say that a test ran: a filter that matches nothing
 * exits cleanly too. So the count is read from the runner's own summary.
 */

// eslint-disable-next-line no-control-regex -- escape sequences are what is removed
const ANSI = /\u001b\[[0-9;]*m/gu;

/** Reads a labelled count such as `3 passed` out of a summary line. */
const labelled = (line: string, label: string): number =>
  Number(new RegExp(`(\\d+) ${label}\\b`, "u").exec(line)?.[1] ?? 0);

/**
 * Summary lines, each with how many tests it says were executed (skipped
 * and pending tests are not). Every runner matches one entry per run.
 */
const SUMMARIES: readonly (readonly [RegExp, (line: string) => number])[] = [
  // node:test, TAP and spec reporters: separate lines for passed and failed.
  [/^(?:#|ℹ) (?:pass|fail) \d+$/u, (line) => Number(/\d+$/u.exec(line)?.[0] ?? 0)],
  // Jest `Tests:  1 failed, 2 passed, 3 total` and Vitest `Tests  2 passed (2)`.
  [/^Tests:? +\d+ \w+/u, (line) => labelled(line, "passed") + labelled(line, "failed")],
  // pytest `==== 1 failed, 2 passed in 0.10s ====`, also without the rule in quiet mode.
  [
    /^(?:=+ )?(?:\d+ \w+, )*\d+ \w+(?:, \d+ \w+)* in \d+(?:\.\d+)?s\b/u,
    (line) => labelled(line, "passed") + labelled(line, "failed"),
  ],
  // Cargo `test result: ok. 3 passed; 0 failed; ...`.
  [
    /^test result: \w+\. \d+ passed; \d+ failed;/u,
    (line) => labelled(line, "passed") + labelled(line, "failed"),
  ],
  // Mocha `3 passing (10ms)` and `1 failing`.
  [/^\d+ (?:passing|failing)\b/u, (line) => Number(/^\d+/u.exec(line)?.[0] ?? 0)],
  // go test -v: one line per test, subtests indented and therefore trimmed into the same form.
  [/^--- (?:PASS|FAIL): /u, () => 1],
];

/** Adds up the executed tests over the lines it is given. */
export interface TestCounter {
  add(line: string): void;
  /** Null when no summary was recognised, which is not the same as zero tests. */
  total(): number | null;
}

/** Creates a counter. It keeps no output. */
export function createTestCounter(): TestCounter {
  let total: number | null = null;
  return {
    add: (line) => {
      const text = line.replace(ANSI, "").trim();
      const summary = SUMMARIES.find(([pattern]) => pattern.test(text));
      if (summary !== undefined) total = (total ?? 0) + summary[1](text);
    },
    total: () => total,
  };
}
