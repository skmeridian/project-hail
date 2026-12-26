/**
 * Whose failure it is, told by the tests of a command and not by its exit
 * code: an old failure would hide a new one behind the same code. Pure.
 *
 * The reports are written by code of the pull request. What they say is
 * evidence and no proof, and every name in them is untrusted text.
 */
import type { ProvingTest, TestNames } from "../../pipeline/handlers/fixPorts.js";
import { standsForFile, testsNamed } from "./testReport.js";
import type { ReportedTest, TestReport } from "./testReport.js";

/** How a command ended that ran to its end. */
export interface CommandRun {
  readonly code: number | null;
  /** Null: there is none, or none that can be read. Nothing is concluded from that. */
  readonly report: TestReport | null;
}

/** How often a test of one name ran and how it ended. */
interface Tally {
  /** For a person: where it is and its name. */
  readonly label: string;
  readonly passed: number;
  readonly failed: number;
  /** It stands for a whole file, so nobody knows what failed in it. */
  readonly isFile: boolean;
}

/** The tests a report names, the skipped ones included. */
type Tests = ReadonlyMap<string, Tally>;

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

/** A report with the paths of the repository in place of those of the copy. */
export const withoutCopy = ({ tests, otherFailures }: TestReport, copy: string): TestReport => ({
  tests: tests.map(({ path, places, outcome }) => ({
    path: path.map((part) => inRepository(part, copy)),
    places: places.map((place) => inRepository(place, copy)),
    outcome,
  })),
  otherFailures,
});

const keyOf = ({ places, path }: ReportedTest): string => JSON.stringify([places, path]);

/** Adds a report up by test. Tests of one name in one place count together. */
function tally({ report }: CommandRun): Tests | null {
  if (report === null) return null;
  const run = new Map<string, Tally>();
  for (const one of report.tests) {
    const { path, places, outcome } = one;
    const label = [...places.slice(0, 1), ...path].filter((part) => part !== "").join(" > ");
    const { passed, failed } = run.get(keyOf(one)) ?? { passed: 0, failed: 0 };
    run.set(keyOf(one), {
      label: label.replace(/\s+/gu, " ").trim().slice(0, MAX_NAME_CHARS),
      passed: passed + (outcome === "passed" ? 1 : 0),
      failed: failed + (outcome === "failed" ? 1 : 0),
      isFile: standsForFile(one),
    });
  }
  return run;
}

const ran = (one: Tally | undefined): number => (one?.passed ?? 0) + (one?.failed ?? 0);
const failures = (run: Tests): Tally[] => [...run.values()].filter(({ failed }) => failed > 0);
/** Several tests of one name that ended differently: which of them failed is not told. */
const isMixed = (one: Tally | undefined): boolean =>
  one !== undefined && one.passed > 0 && one.failed > 0;

/** The tests a run's report names as failed. Empty as well when there is no report. */
export const failedTests = (run: CommandRun): string[] =>
  failures(tally(run) ?? new Map()).map(({ label }) => label);

/** The tests of a command that failed twice on the commit with the fix. */
export interface FailedTwice {
  /** The tests that failed both times, or failed once and did not run the other time: how often each. */
  readonly failing: ReadonlyMap<string, Tally>;
  /** Tests that failed one time and passed the other. */
  readonly unstable: ReadonlyMap<string, string>;
}

/**
 * Compares the two runs on the commit with the fix. Null when the reports do
 * not explain both failures: a report is missing or names no failed test.
 */
export function failedTwice(one: CommandRun, other: CommandRun): FailedTwice | null {
  const [first, again] = [tally(one), tally(other)];
  if (first === null || again === null) return null;
  if (failures(first).length === 0 || failures(again).length === 0) return null;
  const failing = new Map<string, Tally>();
  const unstable = new Map<string, string>();
  for (const [key, test] of new Map([...first, ...again])) {
    const failed = [first.get(key), again.get(key)]
      .filter((run) => ran(run) > 0)
      .map((run) => run?.failed ?? 0);
    if (failed.length === 0) continue;
    const always = Math.min(...failed);
    if (always > 0) failing.set(key, { ...test, failed: always });
    if (Math.max(...failed) > always) unstable.set(key, test.label);
  }
  return { failing, unstable };
}

/** What the run without the fix says about a command that fails there too. */
export type Judged =
  /** The fix broke something. `old` fails without it as well. */
  | { readonly kind: "the-fix"; readonly old: readonly string[] }
  /** Every test that fails also fails without the fix, and every test that passes there ran. */
  | {
      readonly kind: "old";
      readonly old: readonly string[];
      /** Failed in one run with the fix, passed in the other and did not fail without it. Absent: none. */
      readonly unreliable?: readonly string[];
    }
  /** Tests that pass without the fix did not run with it, so nobody knows how they end. */
  | { readonly kind: "missing" }
  /** The reports do not say whose failure it is. */
  | { readonly kind: "unclear" };

/**
 * Judges a command that failed twice with the fix and failed without it.
 *
 * Invariants:
 * - `old` only when the reports explain all three failures and no test newly
 *   fails. One that fails more often than without the fix is new, however
 *   many old ones there are.
 * - Nothing is `old` beside a failure that belongs to no test: an error of a
 *   suite or a file, or another exit code with the fix than without it. What
 *   gives the same code on both sides and stands in no report stays unseen.
 * - Nothing is `old` when several tests share a name and ended differently: the
 *   fix may have repaired one and broken the other.
 * - A command whose whole report names no test with the fix, twice, and some
 *   without it could not load its tests because of the fix.
 * - Nothing is concluded from a missing report.
 */
export function judgeTests(first: CommandRun, again: CommandRun, without: CommandRun): Judged {
  const runs = [first, again, without];
  const [one, other, before] = [tally(first), tally(again), tally(without)];
  if (one === null || other === null || before === null) return { kind: "unclear" };
  if (one.size === 0 && other.size === 0 && before.size > 0) return { kind: "the-fix", old: [] };
  const twice = failedTwice(first, again);
  if (twice === null) return { kind: "unclear" };
  const old: string[] = [];
  let absent = false;
  let isNew = false;
  let unclear =
    failures(before).length === 0 ||
    runs.some(({ report }) => report?.otherFailures === true) ||
    new Set(runs.map(({ code }) => code)).size > 1;
  for (const [key, { failed, label, isFile }] of twice.failing) {
    const there = before.get(key);
    if ((there?.failed ?? 0) >= failed) {
      old.push(label);
      if (isFile || [one, other, before].some((run) => isMixed(run.get(key)))) unclear = true;
    } else if (ran(there) === 0) absent = true;
    else isNew = true;
  }
  if (isNew) return { kind: "the-fix", old };
  if (unclear) return { kind: "unclear" };
  if (absent) return { kind: "the-fix", old };
  const missing = [...before].some(
    ([key, there]) =>
      there.passed > 0 && Math.max(ran(one.get(key)), ran(other.get(key))) < ran(there),
  );
  if (missing) return { kind: "missing" };
  // It holds nothing back, because one run passed, but the fix may have caused it.
  const unreliable = [...twice.unstable].flatMap(([key, label]) =>
    (before.get(key)?.failed ?? 0) === 0 ? [label] : [],
  );
  return { kind: "old", old, ...(unreliable.length === 0 ? {} : { unreliable }) };
}

/**
 * Whether a report puts a test in exactly this file; null when it does not say
 * so for sure. The report went through {@link withoutCopy}.
 */
function isIn({ places, path }: ReportedTest, file: string): boolean | null {
  const extension = file.slice(file.lastIndexOf("."));
  const files = [...places, ...path.slice(0, -1)]
    .map((place) => place.replace(/\\/gu, "/").replace(/^\.\//u, ""))
    .filter((place) => place.endsWith(extension));
  if (files.includes(file)) return true;
  // A shorter path may start at the directory of a package, of this one or of another.
  // A longer one starts at the repository too, so it is another file.
  const maybe = files.some((at) => file.endsWith(`/${at}`));
  return files.length === 0 || maybe ? null : false;
}

/**
 * Whether every fix is proved by a test that ran and passed on the commit with
 * the fix.
 *
 * Invariants:
 * - Silence is no proof. No claim, a claim without a test, a test in no
 *   report, one that was skipped, one of the same name in another file, and
 *   one that failed in any run all give false.
 * - Where no report gives the exact path of the file, the name must belong to
 *   exactly one test of all commands.
 *
 * @param commands for each command its runs, the last one last
 */
export function areProved(
  proofs: readonly ProvingTest[],
  commands: readonly (readonly CommandRun[])[],
): boolean {
  const testsOf = ({ report }: CommandRun): readonly ReportedTest[] => report?.tests ?? [];
  return (
    proofs.length > 0 &&
    proofs.every(({ test: file, testName }) => {
      if (file === undefined || testName === undefined) return false;
      const last = commands.flatMap((runs) => runs.slice(-1)).flatMap(testsOf);
      const named = testsNamed(last, testName, file);
      const there = named.filter((one) => isIn(one, file) === true);
      const [only, ...more] = there.length > 0 ? there : named;
      if (only === undefined || isIn(only, file) === false) return false;
      if (there.length === 0 && more.length > 0) return false;
      const keys = new Set([only, ...more].map(keyOf));
      return (
        [only, ...more].some(({ outcome }) => outcome === "passed") &&
        !commands
          .flat()
          .flatMap(testsOf)
          .some((one) => one.outcome === "failed" && keys.has(keyOf(one)))
      );
    })
  );
}
