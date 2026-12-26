import { FULL_COMMIT_ID } from "../util/commitId.js";
import { normalisePath } from "./pathMatch.js";

/** One line a change adds, with where it lands in the new file. */
export interface AddedLine {
  /** Path of the file after the change, with forward slashes. */
  readonly path: string;
  /** 1-based line number in the new file. */
  readonly line: number;
  readonly text: string;
  /** The commit that adds the line, when the text is a history (see {@link parseUnifiedDiff}). */
  readonly commit?: string;
}

/** A file a diff creates or modifies, and the commit that does it when the text is a history. */
export interface TouchedFile {
  readonly path: string;
  readonly commit?: string;
}

/** One line of a commit object: a header with a name or an e-mail address, or a line of the message. */
export interface CommitLine {
  readonly commit: string;
  /** 1-based line number in the object. */
  readonly line: number;
  readonly text: string;
}

/** A file that has this name only since the change: a new, renamed or copied one. */
export interface NewFile {
  readonly path: string;
  /** The header line that names it, for a scan of the name. */
  readonly header: string;
  readonly commit?: string;
}

/** What a unified diff adds. */
export interface ParsedDiff {
  readonly added: readonly AddedLine[];
  /** Every file the diff creates or modifies (not deleted ones), including binary and renamed files. */
  readonly files: readonly string[];
  /** The same files, once per commit that touches them. */
  readonly touched: readonly TouchedFile[];
  /** The files that are new under their name, empty ones included. */
  readonly created: readonly NewFile[];
  /** The lines of the commit objects, when the text is a history that shows them. */
  readonly objects: readonly CommitLine[];
  /**
   * False when the text does not show every added line: it ends inside a
   * hunk or a commit object, a commit object was too long to show, a hunk holds something that is no diff line, or git left the
   * content of a file out ("Binary files ... differ"). Nothing that is
   * missing may be taken for harmless.
   */
  readonly complete: boolean;
}

/** The line `git log --format="commit %H"` prints before each commit's diff. */
const COMMIT = new RegExp(`^commit (${FULL_COMMIT_ID})$`, "u");
/** The line `readHistory` puts before a stored commit object: its id, and its number of lines or `too-long`. */
const COMMIT_OBJECT = new RegExp(
  String.raw`^commit-object (${FULL_COMMIT_ID}) (\d+|too-long)$`,
  "u",
);
/** What git prints in place of content it does not show. */
const LEFT_OUT = /^(?:Binary files .* differ|GIT binary patch)$/u;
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
 *
 * The text may also be a history, `git log -p` with the format `commit %H`:
 * each added line then names its commit. The commit line is read outside
 * hunks only, so file content cannot forge one. A stored commit object is
 * read by its number of lines, so a message cannot forge one either, nor hide
 * what follows it.
 */
export function parseUnifiedDiff(diff: string): ParsedDiff {
  const added: AddedLine[] = [];
  const files = new Set<string>();
  const touched: TouchedFile[] = [];
  const created: NewFile[] = [];
  let diffHeader = "";
  const objects: CommitLine[] = [];
  let object: { readonly commit: string; readonly lines: number } | null = null;
  let objectLine = 0;
  let path: string | null = null;
  let commit: { readonly commit: string } | undefined;
  let complete = true;
  const touch = (file: string): void => {
    files.add(file);
    touched.push({ path: file, ...commit });
  };
  let oldLeft = 0;
  let newLeft = 0;
  let lineNo = 0;

  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop(); // the end of the last line, not a line
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (object !== null) {
      objectLine += 1;
      objects.push({ commit: object.commit, line: objectLine, text: line });
      if (objectLine >= object.lines) object = null;
      continue;
    }
    if (oldLeft > 0 || newLeft > 0) {
      const marker = line.charAt(0);
      if (marker === "+" && newLeft > 0) {
        if (path !== null) added.push({ path, line: lineNo, text: line.slice(1), ...commit });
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
      complete = false;
    }
    const header = COMMIT.exec(line);
    if (header?.[1] !== undefined) {
      commit = { commit: header[1] };
      path = null;
      continue;
    }
    const stored = COMMIT_OBJECT.exec(line);
    if (stored?.[1] !== undefined) {
      const count = Number(stored[2]);
      if (count > 0) object = { commit: stored[1], lines: count };
      else complete = false; // `too-long` is no number
      objectLine = 0;
      continue;
    }
    if (LEFT_OUT.test(line)) {
      complete = false;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      diffHeader = line;
      continue;
    }
    if (line.startsWith("new file mode ")) {
      // `diff --git a/<name> b/<name>`: both names are the same, so the second half is one of them.
      const names = diffHeader.slice("diff --git ".length);
      const path = headerPath(names.slice(Math.ceil(names.length / 2))) ?? "";
      created.push({ path, header: diffHeader, ...commit });
      continue;
    }
    if (line.startsWith("+++ ")) {
      path = headerPath(line.slice(4));
      if (path !== null) touch(path);
      continue;
    }
    if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      const renamed = normalisePath(line.slice(line.indexOf(" to ") + 4));
      touch(renamed);
      created.push({ path: renamed, header: line, ...commit });
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk !== null) {
      oldLeft = Number(hunk[1] ?? "1");
      lineNo = Number(hunk[2] ?? "1");
      newLeft = Number(hunk[3] ?? "1");
    } else if (line.startsWith("@@")) {
      complete = false; // a header cut short, or of a kind this parser does not read
    }
  }
  if (oldLeft > 0 || newLeft > 0 || object !== null) complete = false;
  return { added, files: [...files], touched, created, objects, complete };
}
