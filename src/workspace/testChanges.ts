/**
 * Reads what a change does to tests from the text of the files: whether it
 * only adds complete new tests, and which scripts the test commands call.
 * Pure, and for JavaScript and TypeScript only.
 *
 * Invariant: anything not recognised with certainty counts as a change to
 * the tests that exist, so the mistake it can make is to ask a person.
 */
import path from "node:path";

/** Lines `from` to `from + count - 1` of the new file, inserted without removing any. */
export interface Insertion {
  readonly from: number;
  readonly count: number;
}

/** File types whose tests can be told apart. */
const READABLE = /\.[cm]?[jt]sx?$/u;
const GROUPS = new Set(["describe", "suite", "context"]);
/** After one of these a slash starts a regular expression; after a name or `]` it divides. */
const REGEX_AFTER = new Set("(,=:[!&|?{;*<>~^%".split(""));
const KEYWORDS = new Set(
  "return typeof case in of delete void throw new do else await yield instanceof".split(" "),
);
const CLOSES: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

interface Scan {
  /** The brackets open at the end, each with the token before it. */
  readonly open: readonly { readonly char: string; readonly head: string }[];
  readonly last: string;
  readonly end: number;
}

/** The end of a regular expression literal that starts at `from`, or null. */
function regexEnd(text: string, from: number): number | null {
  let inClass = false;
  for (let i = from + 1; i < text.length && text[i] !== "\n"; i += 1) {
    const c = text[i];
    if (c === "\\") i += 1;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return i + 1;
  }
  return null;
}

/**
 * Follows brackets, strings, templates, comments and regular expressions
 * from `start` to the end of the text, or, with `blocks`, to the brace that
 * closes the block it started in; `blocks` then gets the start and the end of
 * every block inside. `each` sees the state before every step. Null when the
 * text cannot be followed.
 */
function scan(
  text: string,
  start: number,
  blocks: Map<number, number> | null = null,
  each?: (state: Scan) => void,
): Scan | null {
  const open: { char: string; head: string; from: number }[] = [];
  let last = "";
  let i = start;
  while (i < text.length) {
    each?.({ open, last, end: i });
    const c = text.charAt(i);
    if (open.at(-1)?.char === "`") {
      if (c === "\\") i += 2;
      else if (text.startsWith("${", i)) {
        open.push({ char: "{", head: "`", from: i + 2 });
        last = "{";
        i += 2;
      } else {
        if (c === "`") open.pop();
        last = "`";
        i += 1;
      }
    } else if (/\s/u.test(c)) {
      i += 1;
    } else if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 2;
    } else if (c === "/") {
      if (REGEX_AFTER.has(last) || KEYWORDS.has(last) || last === "") {
        const end = regexEnd(text, i);
        if (end === null) return null;
        i = end;
        last = "/re/";
      } else if (/^[\p{L}\d_$.]+$/u.test(last) || last === "]") {
        i += 1;
        last = "*";
      } else return null;
    } else if (c === '"' || c === "'") {
      const string = /"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'/uy;
      string.lastIndex = i;
      if (!string.test(text)) return null;
      i = string.lastIndex;
      last = '"';
    } else if ("([{`".includes(c)) {
      open.push({ char: c, head: last, from: i + 1 });
      last = c;
      i += 1;
    } else if (c in CLOSES) {
      if (blocks !== null && open.length === 0) return c === "}" ? { open, last, end: i } : null;
      const block = open.pop();
      if (block === undefined || block.char !== CLOSES[c]) return null;
      if (c === "}") blocks?.set(block.from, i);
      last = c;
      i += 1;
    } else {
      const word = /[\p{L}\d_$.]+/uy;
      word.lastIndex = i;
      const found = word.exec(text)?.[0];
      last = found ?? c;
      i += last.length;
    }
  }
  each?.({ open, last, end: i });
  return blocks !== null ? null : { open, last, end: i };
}

/** How deep groups of tests may stand in one another before a text is not followed any more. */
const MAX_GROUPS = 100;

/** Whether new statements may start at this place without being inside a test, hook or function. */
function betweenTests({ open, last }: Scan): boolean {
  if (!["", ";", "{", "}"].includes(last) || open.length > 2 * MAX_GROUPS) return false;
  return open.every(({ char, head }, index) =>
    index % 2 === 0
      ? char === "(" && GROUPS.has(head)
      : char === "{" && (head === ">" || head === ")"),
  );
}

/** The places of `places` where new statements may start, found in one pass over the text. */
function placesBetweenTests(text: string, places: readonly number[]): Set<number> {
  const wanted = [...new Set(places)].sort((a, b) => a - b);
  const found = new Set<number>();
  let next = 0;
  scan(text, 0, null, (state) => {
    // A place that was passed over is inside a string or a comment.
    while ((wanted[next] ?? Infinity) < state.end) next += 1;
    if (wanted[next] === state.end && betweenTests(state)) found.add(state.end);
  });
  return found;
}

const STRING = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const CALLBACK = String.raw`(?:async\s*)?(?:\(\s*\w*\s*\)\s*=>|function\s*\(\s*\w*\s*\))\s*\{`;
const TEST_CALL = `(?:(?:await|void)\\s+)?(it|test|describe|suite|context)\\(\\s*(?:${STRING})\\s*,\\s*${CALLBACK}`;
const GAP = /(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/uy;
/** Replacing a module reaches beyond the test that asks for it: runners hoist the call. */
const REPLACES_MODULE =
  /\.\s*(?:do|un|dont|unstable_)?mock(?:module)?\s*\(|\bmock\s*\.\s*module\b/iu;

/** Whether a text is nothing but complete tests and groups of tests. */
function isOnlyTests(text: string): boolean {
  /** The blocks of the group that was read, so that the groups inside are not read again. */
  const blocks = new Map<number, number>();
  /** Where the open groups end. */
  const groups: number[] = [];
  let i = 0;
  const skip = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = i;
    const found = pattern.exec(text);
    if (found !== null) i = pattern.lastIndex;
    return found;
  };
  for (;;) {
    skip(GAP);
    if (i === groups.at(-1)) {
      groups.pop();
      i += 1;
      if (skip(/\s*\)\s*;?/uy) === null) return false;
      continue;
    }
    if (i >= text.length) return true;
    const call = skip(new RegExp(TEST_CALL, "uy"));
    if (call === null) return false;
    const end = blocks.get(i) ?? scan(text, i, blocks)?.end;
    if (end === undefined) return false;
    if (GROUPS.has(call[1] ?? "")) {
      if (groups.push(end) > MAX_GROUPS) return false;
      continue;
    }
    if (REPLACES_MODULE.test(text.slice(i, end))) return false;
    i = end + 1;
    if (skip(/\s*\)\s*;?/uy) === null) return false;
  }
}

/** A longer test file is not judged: its changes stay guarded. */
const MAX_TEST_FILE = 2 * 1024 * 1024;

/**
 * Whether insertions into an existing test file add complete new tests and
 * nothing else. Imports, hooks, mocks and any line inside an existing test
 * are not that: they can change what the existing tests do.
 */
export function addsOnlyTests(
  file: string,
  newText: string,
  insertions: readonly Insertion[],
): boolean {
  if (!READABLE.test(file) || insertions.length === 0) return false;
  const text = newText.replace(/\r\n/gu, "\n");
  if (text.length > MAX_TEST_FILE) return false;
  const lines = text.split("\n");
  const starts = [0];
  for (const line of lines) starts.push((starts.at(-1) ?? 0) + line.length + 1);
  const startOf = (line: number): number => Math.min(starts[line - 1] ?? text.length, text.length);
  const between = placesBetweenTests(
    text,
    insertions.map(({ from }) => startOf(from)),
  );
  return insertions.every(
    ({ from, count }) =>
      between.has(startOf(from)) && isOnlyTests(lines.slice(from - 1, from - 1 + count).join("\n")),
  );
}

const TEST_SCRIPT = /test|spec|e2e|check|verify/iu;

/** The files a manifest's test scripts name, directly or through other scripts, as repository paths. */
export function filesOfTestScripts(manifestPath: string, manifest: string): Set<string> {
  const files = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return files;
  }
  const scripts = new Map<string, unknown>(
    Object.entries((parsed as { scripts?: object } | null)?.scripts ?? {}),
  );
  const queue = [...scripts.keys()].filter((name) => TEST_SCRIPT.test(name));
  const seen = new Set(queue);
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    const command = scripts.get(name);
    if (typeof command !== "string") continue;
    for (const word of command.split(/[\s"'=;&|()]+/u)) {
      if (word === "") continue;
      files.add(path.posix.join(path.posix.dirname(manifestPath), word));
      if (scripts.has(word) && !seen.has(word)) {
        seen.add(word);
        queue.push(word);
      }
    }
  }
  return files;
}

/** Drops a script extension and a trailing `/index`, so an import and the file it means compare equal. */
export const moduleOf = (file: string): string =>
  file.replace(READABLE, "").replace(/\/index$/u, "");
