/**
 * Finds the first added module a test file refers to using a deliberately
 * small text scan. Comments do not count. It does not parse strings, templates, aliases,
 * package imports, Python dynamic imports, or computed require/import calls.
 */
const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
/** What a written extension can stand for in the source: `./a.js` is often `a.ts`. */
const WRITTEN_FOR: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

function insidePath(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length === 0 ? null : parts.join("/");
}

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** Without block comments, and without lines that are nothing but a comment. */
const withoutComments = (text: string): string =>
  text.replace(/\/\*[^]*?\*\//gu, " ").replace(/^[ \t]*(?:\/\/|#).*$/gmu, "");

function specifiers(source: string): string[] {
  const text = withoutComments(source);
  const found: { at: number; value: string }[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:[^'";]*?\s+from\s*)?['"](\.{1,2}\/[^'"]+)['"]/gu,
    /\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gu,
    /\brequire\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gu,
    /^\s*from\s+(\.{1,}[^\s]+)\s+import\b/gmu,
    /^\s*from\s+(\.+)\s+import\s+([A-Za-z_]\w*)/gmu,
    /^\s*import\s+(\.{1,}[^\s]+)\s*$/gmu,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const value = match[2] === undefined ? match[1] : `${match[1]}${match[2]}`;
      const at = match.index;
      if (value !== undefined && at !== undefined) found.push({ at, value });
    }
  }
  return found.sort((a, b) => a.at - b.at).map(({ value }) => value);
}

function candidates(specifier: string, source: string): string[] {
  const python = !specifier.startsWith("./") && !specifier.startsWith("../");
  let base: string | null;
  if (python) {
    const dots = /^\.+/u.exec(specifier)?.[0].length ?? 0;
    if (dots === 0) return [];
    const parent = dirname(source).split("/").filter(Boolean);
    const climb = Math.max(0, dots - 1);
    if (climb > parent.length) return [];
    parent.length -= climb;
    const tail = specifier.slice(dots).replaceAll(".", "/");
    base = insidePath([...parent, tail].filter(Boolean).join("/"));
  } else {
    base = insidePath(`${dirname(source)}/${specifier}`);
  }
  if (base === null) return [];
  const result: string[] = [base];
  if (python) return [base, `${base}.py`, `${base}/__init__.py`];
  const written = /\.[^./]+$/u.exec(base)?.[0] ?? "";
  for (const ext of WRITTEN_FOR[written] ?? [])
    result.push(`${base.slice(0, -written.length)}${ext}`);
  // Also behind a dot that is part of the name, as in `./users.service`.
  for (const ext of SCRIPT_EXTENSIONS) result.push(`${base}${ext}`, `${base}/index${ext}`);
  return result;
}

/** Returns the first relative dependency found in `addedPaths`, or null. */
export function addedModuleNeeded(
  testFile: { readonly path: string; readonly text: string },
  addedPaths: readonly string[],
): string | null {
  const added = new Set(addedPaths.map(insidePath).filter((path): path is string => path !== null));
  for (const specifier of specifiers(testFile.text)) {
    for (const candidate of candidates(specifier, testFile.path)) {
      if (added.has(candidate)) return candidate;
    }
  }
  return null;
}
