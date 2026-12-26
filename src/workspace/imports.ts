/**
 * Reads what a JavaScript or TypeScript file imports. Pure, and lenient:
 * a text that cannot be followed is still read, but marked as not certain.
 */

/** What a file imports. */
export interface FileImports {
  /** The specifiers written as plain text, as in `import "./a.js"`. */
  readonly specifiers: readonly string[];
  /** Imports whose target is computed: the plain text inside each, in order. */
  readonly computed: readonly (readonly string[])[];
  /** False when the text could not be followed, so a specifier may stand in a comment or a string. */
  readonly certain: boolean;
  /** False when the text is nested too deeply to be read to its end: it may import anything. */
  readonly complete: boolean;
}

/** After one of these a slash starts a regular expression, not a division. */
const REGEX_AFTER =
  /(?:^|[(,=:[!&|?{};+*<>~^%-]|\b(?:return|typeof|case|in|of|do|else|await|yield))$/u;
/** How deep templates may stand in one another before a text is given up. */
const MAX_NESTING = 200;

/** Where a string that starts at `from` closes, or the place where it turns out to be none. */
function stringEnd(text: string, from: number): { readonly at: number; readonly closed: boolean } {
  const quote = text[from];
  let at = from + 1;
  while (at < text.length) {
    if (text[at] === quote) return { at, closed: true };
    if (text[at] === "\n") break;
    at += text[at] === "\\" ? 2 : 1;
  }
  return { at, closed: false };
}

/**
 * The index after a regular expression that starts at `from`, or null when
 * there is none. `passed` holds the places seen before, for each side of a
 * character class: the end depends on nothing else, so none is read twice.
 */
function regexEnd(text: string, from: number, passed: Set<number>): number | null {
  if (text[from + 1] === "/" || text[from + 1] === "*") return null;
  let inClass = false;
  let at = from + 1;
  while (at < text.length && text[at] !== "\n") {
    const place = at * 2 + (inClass ? 1 : 0);
    if (passed.has(place)) return null;
    passed.add(place);
    const c = text[at];
    if (c === "/" && !inClass) return at + 1;
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "\\") {
      at += 1;
      if (text[at] === "\n") return null;
    }
    at += 1;
  }
  return null;
}

interface Masked {
  /** The code without comments; each string or template is `"n"`, its index in `texts`. */
  readonly code: string;
  /** The plain parts of each string or template; more than one when something is computed between them. */
  readonly texts: readonly (readonly string[])[];
  readonly certain: boolean;
  readonly complete: boolean;
}

/** Takes comments out and replaces every string, so that only code is left to search. */
function mask(text: string): Masked {
  const texts: string[][] = [];
  const nested: string[] = [];
  let certain = true;
  let complete = true;
  let templates = 0;
  let i = 0;
  /** Up to where a quote is known not to open a string. */
  const lost: Record<string, number> = { '"': 0, "'": 0 };
  const passed = new Set<number>();

  const template = (): string => {
    const parts = [""];
    i += 1;
    templates += 1;
    if (templates > MAX_NESTING) {
      complete = false;
      i = text.length;
    }
    while (i < text.length && text[i] !== "`") {
      if (text.startsWith("${", i)) {
        i += 2;
        nested.push(code(true));
        parts.push("");
      } else {
        if (text[i] === "\\") i += 1;
        parts.push((parts.pop() ?? "") + text.charAt(i));
        i += 1;
      }
    }
    if (i >= text.length) certain = false;
    i += 1;
    templates -= 1;
    return `"${String(texts.push(parts) - 1)}"`;
  };

  const code = (inTemplate: boolean): string => {
    const out: string[] = [];
    let tail = "";
    const write = (part: string): void => {
      out.push(part);
      tail = (tail + part).slice(-12);
    };
    let depth = 0;
    while (i < text.length) {
      const c = text.charAt(i);
      if (c === "`") {
        write(template());
        continue;
      }
      if (inTemplate && c === "}" && depth === 0) {
        i += 1;
        return out.join("");
      }
      if (c === "{") depth += 1;
      if (c === "}") depth -= 1;
      if (text.startsWith("//", i)) {
        const end = text.indexOf("\n", i);
        i = end < 0 ? text.length : end;
        continue;
      }
      if (text.startsWith("/*", i)) {
        const end = text.indexOf("*/", i + 2);
        if (end < 0) certain = false;
        i = end < 0 ? text.length : end + 2;
        write(" ");
        continue;
      }
      if ((c === '"' || c === "'") && i >= (lost[c] ?? 0)) {
        const { at, closed } = stringEnd(text, i);
        if (closed) {
          write(`"${String(texts.push([text.slice(i + 1, at)]) - 1)}"`);
          i = at + 1;
          continue;
        }
        lost[c] = at;
      }
      if (c === "/" && REGEX_AFTER.test(tail.trimEnd())) {
        const end = regexEnd(text, i, passed);
        if (end !== null) {
          write(" 0 ");
          i = end;
          continue;
        }
      }
      // A lone quote, as in the text of a JSX element, must not look like a masked string.
      write(c === '"' ? " " : c);
      i += 1;
    }
    if (inTemplate) certain = false;
    return out.join("");
  };

  const top = code(false);
  return { code: [top, ...nested].join("\n;"), texts, certain, complete };
}

const PLAIN =
  /(?<![.\w$])(?:from|import)\s*"(\d+)"|\bnew\s+URL\s*\(\s*"(\d+)"\s*,\s*import\.meta\.url/gu;
const LOADS =
  /\brequire\.resolve|\bimport\.meta\.glob|(?<![.\w$])(?:import|require)|\.(?:requireActual|importActual)/gu;
/** How often a text is read again, at most, for calls inside the arguments of others. */
const MAX_REREADS = 8;

interface Call {
  readonly name: string;
  /** Index of the opening parenthesis. */
  readonly open: number;
  /** Whether type arguments stand between the name and the parenthesis. */
  readonly typed: boolean;
}

/** The calls of what `names` finds, with or without type arguments that hold no parentheses. */
function* callsOf(code: string, names: RegExp): Generator<Call> {
  const space = /\s*/uy;
  const parenthesis = /[()]/gu;
  // The next parenthesis and the last sign before it, kept while they are ahead.
  let next = -1;
  let before = -1;
  let last = -1;
  for (const { 0: name, index } of code.matchAll(names)) {
    space.lastIndex = index + name.length;
    space.exec(code);
    const at = space.lastIndex;
    let open = code[at] === "(" ? at : -1;
    if (code[at] === "<") {
      if (next <= at) {
        parenthesis.lastIndex = at;
        next = parenthesis.exec(code)?.index ?? code.length;
        before = next - 1;
        while (before > at && /\s/u.test(code.charAt(before))) before -= 1;
      }
      if (code[next] === "(" && before > at && code[before] === ">") open = next;
    }
    if (open < 0 || open === last) continue;
    last = open;
    yield { name, open, typed: open !== at };
  }
}

/** For each opening parenthesis the index of the one that closes it. */
function closings(code: string): ReadonlyMap<number, number> {
  const closes = new Map<number, number>();
  const open: number[] = [];
  for (const { 0: sign, index } of code.matchAll(/[()]/gu)) {
    if (sign === "(") open.push(index);
    else {
      const start = open.pop();
      if (start !== undefined) closes.set(start, index);
    }
  }
  return closes;
}

/** Reads the imports of a file's text. */
export function readImports(text: string): FileImports {
  const { code, texts, certain, ...masked } = mask(text);
  let { complete } = masked;
  const specifiers = new Set<string>();
  const computed: string[][] = [];
  const partsAt = (index: string | undefined): readonly string[] => texts[Number(index)] ?? [];
  const addPlain = (index: string | undefined): void => {
    const parts = partsAt(index);
    if (parts.length === 1 && parts[0] !== undefined) specifiers.add(parts[0]);
  };
  for (const [, first, second] of code.matchAll(PLAIN)) addPlain(first ?? second);

  const closes = closings(code);
  const only = /\s*"(\d+)"\s*(?:([,)])|$)/uy;
  let nothingWritten = false;
  let left = MAX_REREADS * code.length;
  for (const { name, open } of callsOf(code, LOADS)) {
    only.lastIndex = open + 1;
    const [, index, after] = only.exec(code) ?? [];
    const isGlob = name.startsWith("import.meta");
    if (!isGlob && index !== undefined && after !== undefined) addPlain(index);
    if (name.startsWith(".")) continue;
    if (!isGlob && index !== undefined && partsAt(index).length === 1) continue;
    const inside = code.slice(open + 1, closes.get(open) ?? code.length);
    left -= inside.length;
    if (left < 0) {
      complete = false;
      break;
    }
    if (inside.trim() === "") continue;
    const written = [...inside.matchAll(/"(\d+)"/gu)].map(([, one]) => partsAt(one));
    if (isGlob) {
      for (const parts of written) computed.push(parts.flatMap((part) => part.split(/\*+/u)));
      continue;
    }
    const parts = written.flat().filter((part) => part !== "");
    if (parts.length > 0) computed.push(parts);
    else nothingWritten = true;
  }
  // Nothing is written where the file is imported: any relative path in the file may be the target.
  if (nothingWritten) {
    for (const [one = "", ...more] of texts) {
      if (more.length === 0 && /^\.{1,2}\//u.test(one)) computed.push([one]);
    }
  }
  if (certain) return { specifiers: [...specifiers], computed, certain, complete };
  // Read once more as plain text, so that nothing after the place that was lost is missed.
  for (const [, one = ""] of text.matchAll(
    /(?:\bfrom|\bimport|\brequire)\s*(?:\(\s*)?["']([^"'\n]+)["']/gu,
  )) {
    specifiers.add(one);
  }
  return { specifiers: [...specifiers], computed, certain, complete };
}

const EXPORTED = /\bexport\b|\bexports\b/gu;
/** An exported function or class, up to where its body starts. */
const EXPORTED_CODE =
  /^export\s+(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\b[^{]*\{|class\b[^{]*\{)|^export\s+(?:default\b|(?:const|let|var)\s+[\w$]+)[^;{]*?=>|^exports\b[^;{]*?(?:=>|\bfunction\b[^{]*(?:\{|$))/u;
/** A name that a parenthesis after it makes a call. */
const CALLED = /(?<![\w$])(?!(?:if|for|while|switch|catch|return)\b)[\w$]+/gu;
/** Calls that only wrap data. */
const WRAPS_DATA = /\bnew\s+(?:Map|Set|Date|URL)\b|\bObject\s*\.\s*freeze\b|\bSymbol\b/gu;

/**
 * Whether a module exports something that does work: a function or a class
 * whose body calls something. False for a module that exports only data, for
 * a function that only returns data, and whenever it cannot be decided.
 */
export function exportsCode(text: string): boolean {
  const { code, certain } = mask(text);
  if (!certain) return false;
  const starts = [...code.matchAll(EXPORTED)].map(({ index }) => index);
  return starts.some((start, at) => {
    const part = code.slice(start, starts[at + 1] ?? code.length);
    const head = EXPORTED_CODE.exec(part);
    if (head === null) return false;
    const body = part.slice(head[0].length).replace(WRAPS_DATA, " = ");
    if (/<[A-Za-z][^<]*>/u.test(body)) return true;
    for (const { open, typed } of callsOf(body, CALLED)) {
      // A space after the sign makes it a comparison.
      if (!typed || body[open - 1] === ">") return true;
    }
    return false;
  });
}

/** The scripts a web page loads from its own site, as relative imports. */
export function readPageScripts(html: string): FileImports {
  const specifiers: string[] = [];
  for (const [tag] of html.matchAll(/<script\b[^>]*/giu)) {
    const one = /\ssrc\s*=\s*["']\/?(?!\/|\w+:)([^"']+)["']/iu.exec(tag)?.[1];
    if (one !== undefined) specifiers.push(one.startsWith(".") ? one : `./${one}`);
  }
  return {
    specifiers,
    computed: [],
    certain: true,
    complete: true,
  };
}

/** Parses JSON that may hold comments and trailing commas, as compiler settings do. Null when it cannot. */
export function parseLooseJson(text: string): unknown {
  // A string or a comment without an end is kept, so that the text is refused.
  const bare = text
    .replace(/^\uFEFF/u, "")
    .replace(
      /("(?:[^"\\]|\\[\s\S])*(?:"|\\?$))|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|($))/gu,
      (whole, kept?: string, open?: string) => (open === undefined ? (kept ?? "") : whole),
    )
    .replace(/("(?:[^"\\]|\\[\s\S])*(?:"|\\?$))|,(?=\s*[}\]])/gu, "$1");
  try {
    return JSON.parse(bare);
  } catch {
    return null;
  }
}
