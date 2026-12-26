/**
 * Reads the report file a test runner wrote: which tests it says it ran and
 * how each ended. Pure.
 *
 * Only a structured report counts. Console output is never read for a
 * result, because a test can print whatever a summary line looks like.
 */

import { ownValue } from "../../util/ownValue.js";
/** Report formats the host reads. Every common runner can write one of them to a file. */
export type ReportFormat = "junit" | "jest-json";

/** One test of a report. */
export interface ReportedTest {
  /** The names of the groups around it, outermost first, then its own. */
  readonly path: readonly string[];
  /** Where the report says the test is: its file, its class. Either may be missing. */
  readonly places: readonly string[];
  readonly outcome: "passed" | "failed" | "skipped";
}

/** What a report says. */
export interface TestReport {
  readonly tests: readonly ReportedTest[];
  /**
   * It tells of a failure that belongs to none of `tests`, such as an error
   * of a whole suite. Nothing says what failed there.
   */
  readonly otherFailures: boolean;
}

const ENTITIES: Readonly<Record<string, string>> = {
  ...{ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" },
};

/** Groups inside each other, at most. A report with more is not read. */
const MAX_DEPTH = 100;

/** The `>` or `›` some runners print between group and test. Starts only where the spacing does. */
export const GROUP_SEPARATOR = /(?<!\s)\s+[>›]\s+/u;

const oneSpaced = (name: string): string => name.replace(/\s+/gu, " ").trim();

function decode(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/giu, (whole, hex, dec, name) => {
    if (typeof name === "string") return ownValue(ENTITIES, name) ?? whole;
    const code = typeof hex === "string" ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const attribute = (attributes: string, name: string): string => {
  const found = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "u").exec(attributes);
  return decode(found?.[1] ?? found?.[2] ?? "");
};

/**
 * Comments, character data and processing instructions are matched so that a
 * tag inside one is never read as a tag. One without an end goes on to the end
 * of the text.
 */
const TOKEN =
  /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<\?[\s\S]*?(?:\?>|$)|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/gu;

/** The failures an element says it holds. Runners count those of its groups in it or not. */
const declared = (attributes: string): number =>
  (Number(attribute(attributes, "failures")) || 0) + (Number(attribute(attributes, "errors")) || 0);

function parseJunit(text: string): TestReport | null {
  const tests: ReportedTest[] = [];
  const open: { tag: string; name: string; declared: number; before: number }[] = [];
  let sawSuite = false;
  let failures = 0;
  let otherFailures = false;
  let test: (ReportedTest & { outcome: ReportedTest["outcome"] }) | null = null;
  for (const [whole, closing, tag, attributes = "", empty] of text.matchAll(TOKEN)) {
    if (tag === undefined) {
      // Without its end, the report was cut short there.
      if (!/(?:--|\]\]|\?)>$/u.test(whole.slice(-3))) return null;
      continue;
    }
    if (closing === "/") {
      const last = open.pop();
      if (last?.tag !== tag) return null;
      if (failures - last.before < last.declared) otherFailures = true;
      if (tag === "testcase" && test !== null) {
        tests.push(test);
        test = null;
      }
      continue;
    }
    if (tag === "testsuite" || tag === "testsuites") sawSuite = true;
    const isGroup = tag === "testsuite" || tag === "testsuites";
    const said = isGroup ? declared(attributes) : 0;
    if (isGroup && empty === "/" && said > 0) otherFailures = true;
    if (tag === "failure" || tag === "error") {
      failures += 1;
      if (test === null) otherFailures = true;
    }
    if (tag === "testcase") {
      const groups = open.filter((one) => one.tag === "testsuite").map((one) => one.name);
      const places = ["file", "classname"]
        .map((name) => attribute(attributes, name))
        .filter((place) => place !== "");
      test = { path: [...groups, attribute(attributes, "name")], places, outcome: "passed" };
      if (empty === "/") {
        tests.push(test);
        test = null;
      }
    } else if (test !== null) {
      if (tag === "failure" || tag === "error") test.outcome = "failed";
      else if (tag === "skipped" && test.outcome === "passed") test.outcome = "skipped";
    }
    if (empty !== "/") {
      if (open.length === MAX_DEPTH) return null;
      const name = oneSpaced(attribute(attributes, "name"));
      open.push({ tag, name, declared: said, before: failures });
    }
  }
  // Something left open is a report cut short.
  return sawSuite && open.length === 0 ? { tests, otherFailures } : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Whether the message of a file tells of an error of the file itself, such as
 * a hook that failed after the tests. Jest puts the errors of the failed tests
 * there too, each under a bullet with the name of the test, and names an error
 * of the file "Test suite failed to run". Vitest writes only the file's own.
 */
function hasOwnError(message: unknown): boolean {
  if (typeof message !== "string") return false;
  const plain = message.replace(/\p{Cc}\[[\d;]*m/gu, "").trim();
  return plain !== "" && (!plain.startsWith("●") || plain.includes("● Test suite failed to run"));
}

function parseJestJson(text: string): TestReport | null {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(root) || !Array.isArray(root["testResults"])) return null;
  const tooDeep = (entry: unknown): boolean =>
    isRecord(entry) && list(entry["ancestorTitles"]).length > MAX_DEPTH;
  const files = list(root["testResults"]);
  if (files.some((file) => isRecord(file) && list(file["assertionResults"]).some(tooDeep))) {
    return null;
  }
  let otherFailures = false;
  const tests = files.flatMap((file): ReportedTest[] => {
    if (!isRecord(file)) return [];
    const entries = list(file["assertionResults"]);
    const places = typeof file["name"] === "string" ? [file["name"]] : [];
    // A file that could not be loaded has no tests, only a status of its own.
    if (entries.length === 0 && file["status"] === "failed" && places.length > 0) {
      return [{ path: places, places, outcome: "failed" }];
    }
    const failed = entries.some((entry) => isRecord(entry) && entry["status"] === "failed");
    if ((file["status"] === "failed" && !failed) || hasOwnError(file["message"])) {
      otherFailures = true;
    }
    return entries.flatMap((entry): ReportedTest[] => {
      if (!isRecord(entry) || typeof entry["title"] !== "string") return [];
      const { status } = entry;
      const groups = list(entry["ancestorTitles"]).filter((name) => typeof name === "string");
      const outcome = status === "passed" || status === "failed" ? status : "skipped";
      return [{ path: [...groups.map(oneSpaced), entry["title"]], places, outcome }];
    });
  });
  // An error outside every test, which Jest counts apart.
  if (tests.every(({ outcome }) => outcome !== "failed") && root["success"] === false) {
    otherFailures = true;
  }
  return { tests, otherFailures };
}

/** What a report says, or null when it is no complete report of that format. */
export function parseReport(format: ReportFormat, text: string): TestReport | null {
  return format === "junit" ? parseJunit(text) : parseJestJson(text);
}

const SEPARATORS = new RegExp(GROUP_SEPARATOR, "gu");
/** Spacing and what is printed between group and test do not distinguish names. */
const fold = (name: string): string => oneSpaced(name.replace(SEPARATORS, " "));

/** Whether the last names of `path`, any number of them, make up the folded name `wanted`. */
function endsWithName(path: readonly string[], wanted: string): boolean {
  let name = "";
  for (let from = path.length - 1; from >= 0; from -= 1) {
    const part = path[from] ?? "";
    name = from === path.length - 1 ? oneSpaced(part) : `${part} ${name}`;
    // Folding takes away less than half of a name.
    if (name.length > 2 * wanted.length + MAX_DEPTH) return false;
    if (fold(name) === wanted) return true;
  }
  return false;
}

/** Some runners put the name of a test into its class as well; a class is no file. */
const FILE_NAME = /^\S+\.[a-z]\w*$/iu;

/** True when a reported test stands for its whole file, by the place the report gives. */
export const standsForFile = ({ path, places }: ReportedTest): boolean =>
  places.some((place) => FILE_NAME.test(place) && isFileEntry(path.at(-1) ?? "", place));

/** True when a reported test is only the file itself: some runners report a file as a passed test when nothing in it ran. */
function isFileEntry(name: string, file: string): boolean {
  const path = name.replace(/\\/gu, "/");
  return path === file || path.endsWith(`/${file}`);
}

/**
 * Whether the report says the file itself failed, which is how runners report
 * a file that could not be loaded.
 */
export const fileFailed = (tests: readonly ReportedTest[], file: string): boolean =>
  tests.some(({ path, outcome }) => outcome === "failed" && isFileEntry(path.at(-1) ?? "", file));

/**
 * The tests of a report that carry a claimed name, alone or with any number
 * of the groups around it. A name shared by several tests names all of them.
 *
 * Invariant: an entry that stands for the file never counts as a test.
 */
export function testsNamed(
  tests: readonly ReportedTest[],
  name: string,
  file: string,
): ReportedTest[] {
  const wanted = fold(name);
  if (wanted === "") return [];
  return tests.filter(
    ({ path }) => !isFileEntry(path.at(-1) ?? "", file) && endsWithName(path, wanted),
  );
}
