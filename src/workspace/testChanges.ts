/**
 * Reads what a change does to tests from the text of the files: whether it
 * only adds complete new tests, which scripts the test commands call, and
 * what a test imports. Pure, and for JavaScript and TypeScript only.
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
 * from `start` to the end of the text, or, with `toBrace`, to the brace that
 * closes the block it started in. Null when the text cannot be followed.
 */
function scan(text: string, start: number, toBrace = false): Scan | null {
  const open: { char: string; head: string }[] = [];
  let last = "";
  let i = start;
  while (i < text.length) {
    const c = text.charAt(i);
    if (open.at(-1)?.char === "`") {
      if (c === "\\") i += 2;
      else if (text.startsWith("${", i)) {
        open.push({ char: "{", head: "`" });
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
      open.push({ char: c, head: last });
      last = c;
      i += 1;
    } else if (c in CLOSES) {
      if (toBrace && open.length === 0) return c === "}" ? { open, last, end: i } : null;
      if (open.pop()?.char !== CLOSES[c]) return null;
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
  return toBrace ? null : { open, last, end: i };
}

/** Whether new statements may start at the end of `before` without being inside a test, hook or function. */
function betweenTests(before: string): boolean {
  const at = scan(before, 0);
  if (at === null || !["", ";", "{", "}"].includes(at.last)) return false;
  return at.open.every(({ char, head }, index) =>
    index % 2 === 0
      ? char === "(" && GROUPS.has(head)
      : char === "{" && (head === ">" || head === ")"),
  );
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
  let i = 0;
  const skip = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = i;
    const found = pattern.exec(text);
    if (found !== null) i = pattern.lastIndex;
    return found;
  };
  for (;;) {
    skip(GAP);
    if (i >= text.length) return true;
    const call = skip(new RegExp(TEST_CALL, "uy"));
    if (call === null) return false;
    const body = scan(text, i, true);
    if (body === null) return false;
    const inside = text.slice(i, body.end);
    if (GROUPS.has(call[1] ?? "") ? !isOnlyTests(inside) : REPLACES_MODULE.test(inside)) {
      return false;
    }
    i = body.end + 1;
    if (skip(/\s*\)\s*;?/uy) === null) return false;
  }
}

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
  const lines = newText.replace(/\r\n/gu, "\n").split("\n");
  return insertions.every(({ from, count }) => {
    const before = lines.slice(0, from - 1).join("\n");
    return betweenTests(before) && isOnlyTests(lines.slice(from - 1, from - 1 + count).join("\n"));
  });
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

/** The modules a test file imports by a relative path, as repository paths without extension. */
export function importsOf(file: string, text: string): Set<string> {
  const found = text.matchAll(
    /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](\.{1,2}\/[^"'\n]+)["']/gu,
  );
  const dir = path.posix.dirname(file);
  return new Set([...found].map(([, target = ""]) => moduleOf(path.posix.join(dir, target))));
}
