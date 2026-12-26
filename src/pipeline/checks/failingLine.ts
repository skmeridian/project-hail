/**
 * Finds the line that says what failed in the output of a check, by rule and
 * without a model, so that a notice can name it.
 */

/** What the output of a failed check says about the failure. Untrusted text. */
export interface FailingLine {
  /** The failing test as its runner printed it. Absent: no line names a test. */
  readonly test?: string;
  /** The error: the one printed for the failure, or the first error line of the output. */
  readonly error?: string;
  /** The file it is in, as printed; for Go, the package. Whether it exists is not known. */
  readonly file?: string;
  readonly line?: number;
  /**
   * The file did not load, so none of its tests ran. This is how the output
   * reads, which the code under test can fake: good for a notice, never for
   * a decision.
   */
  readonly loadFailed?: true;
}

/** Most characters kept of a test name or an error. */
export const MAX_FAILING_LINE_CHARS = 200;
/** How many lines below a test's own line its error may stand. */
const ERROR_WITHIN = 25;
/** Characters of a line that are looked at, so that a hostile line costs little. */
const LOOK_AT_CHARS = 1000;

/**
 * How test runners print one failed test. The first group is its name, the
 * optional second one the error on the same line. A summary such as
 * "3 tests failed" names no test and must not match.
 */
const FAILED_TEST: readonly RegExp[] = [
  // Python: FAILED tests/test_cart.py::test_total - AssertionError: ...
  /^(?:FAILED|ERROR) (\S+::.+?)(?: - (.+))?$/u,
  // Go: --- FAIL: TestTotal (0.00s)
  /^--- FAIL: (\S+)/u,
  // Rust: test cart::total ... FAILED
  /^test (\S.*?) \.\.\. FAILED$/u,
  // TAP: not ok 3 - adds the total
  /^not ok \d+ - (.+?)(?: # .*)?$/u,
  // Runners with a mark in front of the name, and a duration behind it
  /^[✖✗✘×] (?!failing tests:?$)(\D.*?)(?: \(?\d+(?:\.\d+)? ?m?s\)?)?$/u,
  // Jest: ● cart › adds the total
  /^● (?!Console$|Validation\b|Test suite failed to run$)(.+)$/u,
  // JVM: CartTest > adds the total FAILED
  /^(\S+ > .+?) FAILED$/u,
  // .NET: Failed Shop.CartTests.Total [12 ms]
  /^Failed (\S.*?) \[[^\]]*\]$/u,
];

/** Jest prints the file above the failures in it. */
const JEST_FILE = /^FAIL\s+(\S+\.\w+)(?: \([^)]*\))?$/u;
/** How runners print a file that did not load. The first group is the file, the second the error. */
const FAILED_LOAD: readonly RegExp[] = [
  // Python: ERROR tests/test_cart.py - ImportError: ...
  /^ERROR ([^\s:]+\.py)(?: - (.+))?$/u,
  // Vitest: FAIL test/cart.test.ts [ test/cart.test.ts ]
  /^FAIL\s+(\S+) \[ \1 \]$/u,
  // Go: FAIL example.test/cart [build failed]
  /^FAIL\s+(\S+) \[(?:build|setup) failed\]$/u,
];

const ERROR_LINE =
  /\b(?:[A-Za-z]*(?:Error|Exception)|error|fatal|panicked|exit code [1-9]\d*)\b|\bexpected\b.*\b(?:got|received|actual|but|to)\b/u;
/** A count of nothing is not an error. */
const NOTHING_FAILED = /\b(?:0|no) (?:errors?|failures?|failed)\b/iu;

function cut(text: string): string {
  const chars = Array.from(text.trim());
  if (chars.length <= MAX_FAILING_LINE_CHARS) return chars.join("");
  return `${chars.slice(0, MAX_FAILING_LINE_CHARS - 1).join("")}…`;
}

function failedTest(line: string): { name: string; error?: string } | null {
  for (const pattern of FAILED_TEST) {
    const found = pattern.exec(line);
    const name = found?.[1]?.trim();
    if (name === undefined || name === "") continue;
    const error = found?.[2];
    return { name, ...(error === undefined ? {} : { error }) };
  }
  return null;
}

/** The failure a line reports; `jestFile` is the last file Jest named. */
function failureOf(line: string, jestFile: string | undefined): FailingLine | null {
  if (line === "● Test suite failed to run") {
    return { loadFailed: true, ...(jestFile === undefined ? {} : { file: jestFile }) };
  }
  for (const pattern of FAILED_LOAD) {
    const [, file, error] = pattern.exec(line) ?? [];
    if (file !== undefined) return { loadFailed: true, file, ...(error ? { error } : {}) };
  }
  const found = failedTest(line);
  if (found === null) return null;
  const file =
    /^(\S+?\.py)::/u.exec(found.name)?.[1] ?? (line.startsWith("● ") ? jestFile : undefined);
  return {
    test: found.name,
    ...(found.error === undefined ? {} : { error: found.error }),
    ...(file === undefined ? {} : { file }),
  };
}

/**
 * The first failed test or unloaded file in `text` and its error, or the first
 * error line when no line names either, or null when neither is there.
 *
 * Invariants:
 * - Only what the output says is returned: no guess, and null is "not found",
 *   never "nothing failed".
 * - A caller may read "no `test`" as "no failed test was found" only for the
 *   part of the output it passed in.
 * - The result is as untrusted as `text`, and as redacted: pass text that
 *   credentials were already removed from. Each part is one line and at most
 *   {@link MAX_FAILING_LINE_CHARS} long.
 */
export function findFailingLine(text: string): FailingLine | null {
  const lines = text.split(/\r\n|\n|\r/u).map((line) =>
    line
      .slice(0, LOOK_AT_CHARS)
      .trim()
      .replace(/^(?:##\[error\]|::error[^:]*::)\s*/u, ""),
  );
  const isError = (line: string): boolean => ERROR_LINE.test(line) && !NOTHING_FAILED.test(line);

  let jestFile: string | undefined;
  for (const [index, line] of lines.entries()) {
    jestFile = JEST_FILE.exec(line)?.[1] ?? jestFile;
    const failure = failureOf(line, jestFile);
    if (failure === null) continue;
    let { error } = failure;
    for (const below of lines.slice(index + 1, index + 1 + ERROR_WITHIN)) {
      if (error !== undefined || failureOf(below, jestFile) !== null) break;
      if (isError(below)) error = below;
    }
    const { test, file } = failure;
    return {
      ...failure,
      ...(test === undefined ? {} : { test: cut(test) }),
      ...(file === undefined ? {} : { file: cut(file) }),
      ...(error === undefined ? {} : { error: cut(error) }),
    };
  }
  const error = lines.find(isError);
  return error === undefined ? null : { error: cut(error) };
}
