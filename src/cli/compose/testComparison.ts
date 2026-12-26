/**
 * Whose failure it is, told by the tests of a command and not by its exit
 * code: an old failure would hide a new one behind the same code. Pure.
 *
 * The reports are written by code of the pull request. What they say is
 * evidence and no proof, and every name in them is untrusted text.
 */
import type { ProvingTest, TestNames } from "../../pipeline/handlers/fixPorts.js";
import { testsNamed } from "./testReport.js";
import type { ReportedTest } from "./testReport.js";

/** How often a test of one name ran and how it ended. */
interface Tally {
  /** For a person: where it is and its name. */
  readonly label: string;
  readonly passed: number;
  readonly failed: number;
}

/** The tests one run of a command reports, without the skipped ones. */
export type TestRun = ReadonlyMap<string, Tally>;

/** Names that are kept, at most, and how long each may be. The count tells the rest. */
const MAX_NAMES = 20;
const MAX_NAME_CHARS = 200;

/** A list of tests as it is told to people and to the fixer. */
export const named = (labels: readonly string[]): TestNames => ({
  names: labels.slice(0, MAX_NAMES),
  count: labels.length,
});

/**
 * A text of a report without the path of the copy the command ran in: every
 * copy has a directory of its own, and the same test must have one name.
 *
 * @param copy the name of the copy's directory, which is unique
 */
function inRepository(text: string, copy: string): string {
  if (!text.includes(copy)) return text;
  const parts = text.replace(/\\/gu, "/").split(`${copy}/repo/`);
  return parts
    .map((part, index) => {
      if (index === parts.length - 1) return part;
      let end = part.length;
      while (end > 0 && !/\s/u.test(part[end - 1] ?? "")) end -= 1;
      return part.slice(0, end);
    })
    .join("");
}

/** The tests of a report with the paths of the repository in place of those of the copy. */
export const withoutCopy = (tests: readonly ReportedTest[], copy: string): ReportedTest[] =>
  tests.map(({ path, places, outcome }) => ({
    path: path.map((part) => inRepository(part, copy)),
    places: places.map((place) => inRepository(place, copy)),
    outcome,
  }));

/** Adds a report up by test. Two tests of one name in one place count together. */
export function tally(tests: readonly ReportedTest[]): TestRun {
  const run = new Map<string, Tally>();
  for (const { path, places, outcome } of tests) {
    if (outcome === "skipped") continue;
    const key = JSON.stringify([places, path]);
    const label = [...places.slice(0, 1), ...path].filter((part) => part !== "").join(" > ");
    const { passed, failed } = run.get(key) ?? { passed: 0, failed: 0 };
    run.set(key, {
      label: label.replace(/\s+/gu, " ").trim().slice(0, MAX_NAME_CHARS),
      passed: passed + (outcome === "passed" ? 1 : 0),
      failed: failed + (outcome === "failed" ? 1 : 0),
    });
  }
  return run;
}

const ran = (one: Tally | undefined): number => (one?.passed ?? 0) + (one?.failed ?? 0);
const failures = (run: TestRun): Tally[] => [...run.values()].filter(({ failed }) => failed > 0);

/** A command that failed twice on the commit with the fix. */
export interface FailedTwice {
  /** The tests that failed both times, or failed once and did not run the other time: how often each. */
  readonly failing: ReadonlyMap<string, Tally>;
  /** Tests that failed one time and passed the other. */
  readonly unstable: readonly string[];
}

/**
 * Compares the two runs on the commit with the fix. Null when the reports do
 * not explain both failures: a report is missing or names no failed test.
 */
export function failedTwice(first: TestRun, again: TestRun): FailedTwice | null {
  if (failures(first).length === 0 || failures(again).length === 0) return null;
  const failing = new Map<string, Tally>();
  const unstable: string[] = [];
  for (const [key, one] of new Map([...first, ...again])) {
    const counts = [first.get(key), again.get(key)].filter((run) => ran(run) > 0);
    const failed = counts.map((run) => run?.failed ?? 0);
    const always = Math.min(...failed);
    if (always > 0) failing.set(key, { ...one, failed: always });
    if (Math.max(...failed) > always) unstable.push(one.label);
  }
  return { failing, unstable };
}

/** What the run without the fix says about a command that fails there too. */
export type Judged =
  /** The fix broke something. `old` fails without it as well. */
  | { readonly kind: "the-fix"; readonly old: readonly string[] }
  /** Every test that fails also fails without the fix, and every test that passes there ran. */
  | { readonly kind: "old"; readonly old: readonly string[] }
  /** Tests that pass without the fix did not run with it, so nobody knows how they end. */
  | { readonly kind: "missing" }
  /** The reports do not tell the tests apart. */
  | { readonly kind: "no-tests" };

/**
 * Judges a command that failed twice with the fix and failed without it.
 *
 * Invariants:
 * - `old` only when no test newly fails: one that fails more often than
 *   without the fix is new, however many old ones there are.
 * - A command that reports no test at all with the fix, twice, and does
 *   without it could not load its tests because of the fix.
 * - Where a report is missing or does not explain a failure, nothing is
 *   concluded from it, unless a failing test is known to pass without the fix.
 */
export function judgeTests(
  first: TestRun,
  again: TestRun,
  without: TestRun,
  twice: FailedTwice | null = failedTwice(first, again),
): Judged {
  if (first.size === 0 && again.size === 0 && without.size > 0) return { kind: "the-fix", old: [] };
  if (twice === null) return { kind: "no-tests" };
  const old: string[] = [];
  let absent = false;
  let isNew = false;
  for (const [key, { failed, label }] of twice.failing) {
    const before = without.get(key);
    if ((before?.failed ?? 0) >= failed) old.push(label);
    else if (before === undefined) absent = true;
    else isNew = true;
  }
  if (isNew) return { kind: "the-fix", old };
  if (failures(without).length === 0) return { kind: "no-tests" };
  if (absent) return { kind: "the-fix", old };
  const missing = [...without].some(
    ([key, before]) =>
      before.passed > 0 && Math.max(ran(first.get(key)), ran(again.get(key))) < ran(before),
  );
  return missing ? { kind: "missing" } : { kind: "old", old };
}

/** Whether a report puts a test in the file. Null when it names no file, only a class or a package. */
function isIn({ places, path }: ReportedTest, file: string): boolean | null {
  const extension = file.slice(file.lastIndexOf("."));
  const files = [...places, ...path.slice(0, -1)]
    .map((place) => place.replace(/\\/gu, "/").replace(/^\.\//u, ""))
    .filter((place) => place.endsWith(extension));
  if (files.length === 0) return null;
  // Written in full, or from the directory of a package.
  return files.some((at) => at === file || at.endsWith(`/${file}`) || file.endsWith(`/${at}`));
}

/**
 * Whether every fix is proved by a test that ran and passed in one of
 * `reports`, each from a run on the commit with the fix.
 *
 * Invariant: silence is no proof. No claim, a claim without a test, a test in
 * no report, one that was skipped, one of the same name in another file, and
 * one that failed in any run all give false.
 */
export function areProved(
  proofs: readonly ProvingTest[],
  reports: readonly (readonly ReportedTest[])[],
): boolean {
  return (
    proofs.length > 0 &&
    proofs.every(({ test: file, testName }) => {
      if (file === undefined || testName === undefined) return false;
      const found = reports
        .flatMap((tests) => testsNamed(tests, testName, file))
        .filter((one) => isIn(one, file) !== false);
      return (
        found.some(({ outcome }) => outcome === "passed") &&
        !found.some(({ outcome }) => outcome === "failed")
      );
    })
  );
}
