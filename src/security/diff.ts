import { normalisePath } from "./pathMatch.js";

/** One line a change adds, with where it lands in the new file. */
export interface AddedLine {
  /** Path of the file after the change, with forward slashes. */
  readonly path: string;
  /** 1-based line number in the new file. */
  readonly line: number;
  readonly text: string;
}

/** What a unified diff adds. */
export interface ParsedDiff {
  readonly added: readonly AddedLine[];
  /** Every file the diff creates or modifies (not deleted ones), including binary and renamed files. */
  readonly files: readonly string[];
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

/** Reads the path from a `+++ ` header, handling the `b/` prefix, a trailing tab and C-style quoting. */
function headerPath(raw: string): string | null {
  let value = raw.replace(/\t.*$/u, "");
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value
      .slice(1, -1)
      .replace(/\\([\\"tn])/gu, (_all, ch: string) => (ch === "t" ? "\t" : ch === "n" ? "\n" : ch));
  }
  if (value === "/dev/null") return null;
  return normalisePath(value.replace(/^[a-z]\//u, ""));
}

/**
 * Extracts the added lines of a unified diff (as printed by `git diff`).
 * Hunk line counts are honoured, so file content that looks like a diff
 * header is never mistaken for one. Accepts `\n` and `\r\n`.
 */
export function parseUnifiedDiff(diff: string): ParsedDiff {
  const added: AddedLine[] = [];
  const files = new Set<string>();
  let path: string | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let lineNo = 0;

  for (const rawLine of diff.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (oldLeft > 0 || newLeft > 0) {
      const marker = line.charAt(0);
      if (marker === "+" && newLeft > 0) {
        if (path !== null) added.push({ path, line: lineNo, text: line.slice(1) });
        lineNo += 1;
        newLeft -= 1;
        continue;
      }
      if (marker === "-" && oldLeft > 0) {
        oldLeft -= 1;
        continue;
      }
      if (marker === "\\") continue; // "\ No newline at end of file"
      if (marker === " " || line === "") {
        oldLeft = Math.max(0, oldLeft - 1);
        newLeft = Math.max(0, newLeft - 1);
        lineNo += 1;
        continue;
      }
      // Anything else ends the hunk early; fall through and read it as a header.
      oldLeft = 0;
      newLeft = 0;
    }
    if (line.startsWith("+++ ")) {
      path = headerPath(line.slice(4));
      if (path !== null) files.add(path);
      continue;
    }
    if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      files.add(normalisePath(line.slice(line.indexOf(" to ") + 4)));
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk !== null) {
      oldLeft = Number(hunk[1] ?? "1");
      lineNo = Number(hunk[2] ?? "1");
      newLeft = Number(hunk[3] ?? "1");
    }
  }
  return { added, files: [...files] };
}
