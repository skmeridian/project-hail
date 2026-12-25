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
}

/** After one of these a slash starts a regular expression, not a division. */
const REGEX_AFTER =
  /(?:^|[(,=:[!&|?{};+*<>~^%-]|\b(?:return|typeof|case|in|of|do|else|await|yield))$/u;
const REGEX = /\/(?![*/])(?:[^\\/[\n]|\\[^\n]|\[(?:[^\]\\\n]|\\[^\n])*\])+\//uy;
const STRING = /"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)'/uy;

interface Masked {
  /** The code without comments; each string or template is `"n"`, its index in `texts`. */
  readonly code: string;
  /** The plain parts of each string or template; more than one when something is computed between them. */
  readonly texts: readonly (readonly string[])[];
  readonly certain: boolean;
}

/** Takes comments out and replaces every string, so that only code is left to search. */
function mask(text: string): Masked {
  const texts: string[][] = [];
  const nested: string[] = [];
  let certain = true;
  let i = 0;

  const template = (): string => {
    const parts = [""];
    i += 1;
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
    return `"${String(texts.push(parts) - 1)}"`;
  };

  const code = (inTemplate: boolean): string => {
    let out = "";
    let depth = 0;
    while (i < text.length) {
      const c = text.charAt(i);
      if (c === "`") {
        out += template();
        continue;
      }
      if (inTemplate && c === "}" && depth === 0) {
        i += 1;
        return out;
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
        out += " ";
        continue;
      }
      if (c === '"' || c === "'") {
        STRING.lastIndex = i;
        const found = STRING.exec(text);
        if (found !== null) {
          out += `"${String(texts.push([found[1] ?? found[2] ?? ""]) - 1)}"`;
          i = STRING.lastIndex;
          continue;
        }
      }
      if (c === "/" && REGEX_AFTER.test(out.slice(-12).trimEnd())) {
        REGEX.lastIndex = i;
        if (REGEX.test(text)) {
          out += " 0 ";
          i = REGEX.lastIndex;
          continue;
        }
      }
      // A lone quote, as in the text of a JSX element, must not look like a masked string.
      out += c === '"' ? " " : c;
      i += 1;
    }
    if (inTemplate) certain = false;
    return out;
  };

  const top = code(false);
  return { code: [top, ...nested].join("\n;"), texts, certain };
}

const PLAIN =
  /(?<![.\w$])(?:from|import)\s*"(\d+)"|(?:(?<![.\w$])(?:import|require)|\brequire\.resolve|\.(?:requireActual|importActual))\s*(?:<[^()]*>)?\s*\(\s*"(\d+)"\s*[,)]|\bnew\s+URL\s*\(\s*"(\d+)"\s*,\s*import\.meta\.url/gu;
const COMPUTED =
  /(?:(?<![.\w$])(?:import|require)|\brequire\.resolve|\bimport\.meta\.glob)\s*(?:<[^()]*>)?\s*\(/gu;

/** The code between an opening parenthesis and the one that closes it. */
function argument(code: string, from: number): string {
  let depth = 1;
  let i = from;
  for (; i < code.length && depth > 0; i += 1) {
    if (code[i] === "(") depth += 1;
    else if (code[i] === ")") depth -= 1;
  }
  return code.slice(from, i - 1);
}

/** Reads the imports of a file's text. */
export function readImports(text: string): FileImports {
  const { code, texts, certain } = mask(text);
  const specifiers = new Set<string>();
  const computed: string[][] = [];
  const partsAt = (index: string | undefined): readonly string[] => texts[Number(index)] ?? [];
  for (const [, first, second, third] of code.matchAll(PLAIN)) {
    const parts = partsAt(first ?? second ?? third);
    if (parts.length === 1 && parts[0] !== undefined) specifiers.add(parts[0]);
  }
  for (const found of code.matchAll(COMPUTED)) {
    const inside = argument(code, found.index + found[0].length);
    if (/^\s*$/u.test(inside)) continue;
    const written = [...inside.matchAll(/"(\d+)"/gu)].map(([, index]) => partsAt(index));
    if (found[0].startsWith("import.meta")) {
      for (const parts of written) computed.push(parts.flatMap((part) => part.split(/\*+/u)));
      continue;
    }
    if (/^\s*"\d+"\s*(?:,|$)/u.test(inside) && written[0]?.length === 1) continue;
    const parts = written.flat().filter((part) => part !== "");
    // Nothing is written where the file is imported: any relative path in the file may be the target.
    if (parts.length > 0) computed.push(parts);
    else {
      for (const [one = ""] of texts.filter((all) => all.length === 1)) {
        if (/^\.{1,2}\//u.test(one)) computed.push([one]);
      }
    }
  }
  if (certain) return { specifiers: [...specifiers], computed, certain };
  // Read once more as plain text, so that nothing after the place that was lost is missed.
  for (const [, one = ""] of text.matchAll(
    /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"'\n]+)["']/gu,
  )) {
    specifiers.add(one);
  }
  return { specifiers: [...specifiers], computed, certain };
}

const EXPORTED = /\bexport\b|\bexports\b/gu;
/** An exported function or class, up to where its body starts. */
const EXPORTED_CODE =
  /^export\s+(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\b[^{]*\{|class\b[^{]*\{)|^export\s+(?:default\b|(?:const|let|var)\s+[\w$]+)[^;{]*?=>|^exports\b[^;{]*?(?:=>|\bfunction\b[^{]*\{)/u;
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
    return /(?!\b(?:if|for|while|switch|catch|return)\b)\b[\w$]+\s*(?:<[^()]*>)?\(|<[A-Za-z][^<]*>/u.test(
      body,
    );
  });
}

/** The scripts a web page loads from its own site, as relative imports. */
export function readPageScripts(html: string): FileImports {
  const found = html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']\/?(?!\/|\w+:)([^"']+)["']/giu);
  return {
    specifiers: [...found].map(([, one = ""]) => (one.startsWith(".") ? one : `./${one}`)),
    computed: [],
    certain: true,
  };
}

/** Parses JSON that may hold comments and trailing commas, as compiler settings do. Null when it cannot. */
export function parseLooseJson(text: string): unknown {
  const bare = text
    .replace(/^\uFEFF/u, "")
    .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, "$1")
    .replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/gu, "$1");
  try {
    return JSON.parse(bare);
  } catch {
    return null;
  }
}
