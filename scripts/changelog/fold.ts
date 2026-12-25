// Pure logic for changelog fragments: parsing a fragment, folding fragments
// into CHANGELOG.md and deciding whether a change may touch CHANGELOG.md.
// Nothing here reads a file or runs a process; scripts/changelog-collect.ts is
// the IO shell. It imports nothing outside this file, so it runs wherever Node
// runs, and every parser accepts both LF and CRLF.

/** The change categories a fragment may use, in the order sections are created. */
export const CATEGORIES = [
  "Added",
  "Changed",
  "Deprecated",
  "Removed",
  "Fixed",
  "Security",
] as const;

/** One of the categories of {@link CATEGORIES}. */
export type Category = (typeof CATEGORIES)[number];

/** One changelog bullet: its category and its text on a single line. */
export interface Entry {
  readonly category: Category;
  readonly text: string;
}

/** A fragment file as read from `changelog.d/`: its file name and its content. */
export interface Fragment {
  readonly name: string;
  readonly text: string;
}

/** The entries of one fragment, or the reasons it is not a valid fragment. */
export interface ParsedFragment {
  readonly entries: readonly Entry[];
  readonly problems: readonly string[];
}

/** The folded changelog, or the reasons nothing was folded. */
export interface FoldResult {
  readonly changelog: string;
  readonly entries: number;
  readonly problems: readonly string[];
}

/** The directory fragments live in, relative to the repository root. */
export const FRAGMENT_DIR = "changelog.d";

/** The file in the fragment directory that is documentation, not a fragment. */
export const FRAGMENT_README = "README.md";

// Lower case only, so two fragments can never differ by case alone on a
// case-insensitive file system.
const FRAGMENT_NAME = /^[a-z0-9][a-z0-9-]*\.md$/;
const ENTRY_START = /^([A-Za-z]+):\s*(.*)$/;
const UNRELEASED = /^## \[Unreleased\]\s*$/i;
const LINK_REFERENCE = /^\[[^\]]+\]:\s/;

const splitLines = (text: string): string[] => text.split(/\r\n|\n|\r/);

const asCategory = (word: string): Category | null =>
  CATEGORIES.find((category) => category === word) ?? null;

/** Whether a file name in `changelog.d/` is a fragment (anything but the README). */
export function isFragmentName(name: string): boolean {
  return name !== FRAGMENT_README;
}

/**
 * Reads one fragment. Every entry starts with `Category: ` at the start of a
 * line; the lines after it, up to a blank line or the next entry, continue the
 * same bullet. A fragment with no entry, an unknown category or text outside an
 * entry is reported, never silently dropped.
 */
export function parseFragment(fragment: Fragment): ParsedFragment {
  const problems: string[] = [];
  const entries: Entry[] = [];
  if (!FRAGMENT_NAME.test(fragment.name)) {
    problems.push(
      `${fragment.name}: a fragment is named <short-slug>.md in lower-case letters, digits and hyphens`,
    );
  }
  let open: { category: Category; parts: string[] } | null = null;
  const close = (): void => {
    if (open === null) return;
    const text = open.parts.join(" ").trim();
    if (text === "") problems.push(`${fragment.name}: "${open.category}:" has no text`);
    else entries.push({ category: open.category, text });
    open = null;
  };
  splitLines(fragment.text).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "") {
      close();
      return;
    }
    const start = ENTRY_START.exec(line);
    const category = start === null ? null : asCategory(start[1] ?? "");
    if (start !== null && category !== null) {
      close();
      open = { category, parts: [start[2] ?? ""] };
      return;
    }
    if (open !== null) {
      open.parts.push(line);
      return;
    }
    problems.push(
      `${fragment.name}:${String(index + 1)}: expected a line starting with one of ${CATEGORIES.map((name) => `"${name}:"`).join(", ")}`,
    );
  });
  close();
  if (entries.length === 0 && problems.length === 0) {
    problems.push(`${fragment.name}: the fragment has no entry`);
  }
  return { entries, problems };
}

/**
 * Folds fragments into the Unreleased section of a changelog. Fragments are
 * taken in file-name order, so the result does not depend on the order the file
 * system lists them in. An entry goes to the end of the first `### Category`
 * section under Unreleased; a missing section is created at the end of
 * Unreleased. If any fragment is invalid, or there is no Unreleased section,
 * the changelog is returned unchanged with the problems, so the caller deletes
 * nothing.
 */
export function foldFragments(changelog: string, fragments: readonly Fragment[]): FoldResult {
  const problems: string[] = [];
  const entries: Entry[] = [];
  const ordered = [...fragments].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const fragment of ordered) {
    const parsed = parseFragment(fragment);
    problems.push(...parsed.problems);
    entries.push(...parsed.entries);
  }
  const eol = changelog.includes("\r\n") ? "\r\n" : "\n";
  const lines = splitLines(changelog);
  const start = lines.findIndex((line) => UNRELEASED.test(line));
  if (start === -1) problems.push('CHANGELOG.md: no "## [Unreleased]" section');
  if (problems.length > 0 || entries.length === 0) return { changelog, entries: 0, problems };

  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.startsWith("## ") || LINK_REFERENCE.test(line)) {
      end = index;
      break;
    }
  }
  // The section body without the blank lines that separate it from what follows.
  const body = lines.slice(start + 1, end);
  while (body.length > 0 && (body[body.length - 1] ?? "").trim() === "") body.pop();

  for (const category of CATEGORIES) {
    const bullets = entries
      .filter((entry) => entry.category === category)
      .map((entry) => `- ${entry.text}`);
    if (bullets.length === 0) continue;
    const heading = body.findIndex((line) => line.trim() === `### ${category}`);
    if (heading === -1) {
      body.push("", `### ${category}`, "", ...bullets);
      continue;
    }
    let next = body.findIndex((line, index) => index > heading && line.startsWith("### "));
    if (next === -1) next = body.length;
    let last = next;
    while (last > heading + 1 && (body[last - 1] ?? "").trim() === "") last -= 1;
    // A heading with nothing under it keeps one blank line before its first bullet.
    body.splice(last, 0, ...(last === heading + 1 ? ["", ...bullets] : bullets));
  }

  const folded = [...lines.slice(0, start + 1), ...body, "", ...lines.slice(end)];
  return { changelog: folded.join(eol), entries: entries.length, problems: [] };
}

/**
 * Decides whether a change may touch CHANGELOG.md, from the output of
 * `git diff --name-status --no-renames`. CHANGELOG.md is changed only by
 * folding, and folding removes the fragments it folded: so a change to
 * CHANGELOG.md with no fragment removed is an edit by hand, and is refused.
 */
export function checkChangelogEdit(nameStatus: string): string[] {
  let changelogTouched = false;
  let fragmentRemoved = false;
  for (const line of splitLines(nameStatus)) {
    const [status, ...rest] = line.split("\t");
    const path = rest.join("\t").replaceAll("\\", "/");
    if (status === undefined || path === "") continue;
    if (path === "CHANGELOG.md") changelogTouched = true;
    const prefix = `${FRAGMENT_DIR}/`;
    if (
      status.startsWith("D") &&
      path.startsWith(prefix) &&
      isFragmentName(path.slice(prefix.length))
    ) {
      fragmentRemoved = true;
    }
  }
  if (!changelogTouched || fragmentRemoved) return [];
  return [
    `CHANGELOG.md is edited directly. Add a fragment under ${FRAGMENT_DIR}/ instead (see ${FRAGMENT_DIR}/${FRAGMENT_README}) and leave CHANGELOG.md as it is on the base branch. Only "pnpm changelog:collect", which folds fragments and removes them, changes CHANGELOG.md.`,
  ];
}
