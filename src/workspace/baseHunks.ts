/** Chooses which parts of the base's diffs are worth showing beside a pull request. Pure. */

/** A unified diff of one file: what stands before the first hunk, and the hunks. */
export interface FileDiff {
  readonly header: string;
  readonly hunks: readonly { readonly text: string; readonly from: number; readonly to: number }[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? /u;

/** Splits the diff of one file. `from` and `to` are the first and last line on the old side. */
export function splitHunks(diff: string): FileDiff {
  const header: string[] = [];
  const hunks: { lines: string[]; from: number; to: number }[] = [];
  for (const line of diff.replace(/\r?\n$/u, "").split("\n")) {
    const match = HUNK.exec(line);
    if (match !== null) {
      const from = Number(match[1]);
      hunks.push({ lines: [line], from, to: from + Math.max(1, Number(match[2] ?? 1)) - 1 });
    } else (hunks.at(-1)?.lines ?? header).push(line);
  }
  return {
    header: header.join("\n"),
    hunks: hunks.map(({ lines, from, to }) => ({ text: lines.join("\n"), from, to })),
  };
}

/** A line longer than this counts as more than one, so a minified file cannot pass as a short one. */
const CHARS_PER_LINE = 200;

/** What a text costs against the limit on lines. */
export function linesOf(text: string): number {
  if (text === "") return 0;
  return text
    .split("\n")
    .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / CHARS_PER_LINE)), 0);
}

/** One file with what each side did to it since the two parted. */
export interface BothSides {
  readonly path: string;
  readonly own: FileDiff;
  readonly base: FileDiff;
}

/** Unchanged lines between a hunk of the base and the pull request's nearest one in that file; 0 where they meet. */
const awayFrom = (own: FileDiff, hunk: FileDiff["hunks"][number]): number =>
  Math.min(...own.hunks.map(({ from, to }) => Math.max(0, from - hunk.to, hunk.from - to)));

/** The order of two distances, which can both be infinite: a side without a hunk is near nothing. */
const byDistance = (a: number, b: number): number => (a === b ? 0 : a - b);

/**
 * The files in which the base worked nearest to the pull request, `maxFiles`
 * at most. Files at the same distance keep their order.
 */
export function nearestFiles(files: readonly BothSides[], maxFiles: number): BothSides[] {
  return files
    .map((file) => ({
      file,
      away: Math.min(...file.base.hunks.map((hunk) => awayFrom(file.own, hunk))),
    }))
    .sort((a, b) => byDistance(a.away, b.away))
    .slice(0, maxFiles)
    .map(({ file }) => file);
}

/** What is shown of one file. */
export interface ShownDiff {
  readonly text: string;
  /** Hunks of the base that were left out. */
  readonly left: number;
}

/**
 * Takes the base's hunks nearest to the pull request's own, over all files,
 * until `maxLines` is used up. A file of which nothing fits is not in the
 * answer. A hunk is whole or absent, and hunks keep the order of the file.
 */
export function nearestHunks(
  files: readonly BothSides[],
  maxLines: number,
): ReadonlyMap<string, ShownDiff> {
  const candidates = files.flatMap(({ path, own, base }) =>
    base.hunks.map((hunk, index) => ({
      ...{ path, index, base, cost: linesOf(hunk.text) },
      away: awayFrom(own, hunk),
    })),
  );
  const nearestFirst = candidates.sort((a, b) => byDistance(a.away, b.away) || a.cost - b.cost);
  const taken = new Map<string, Set<number>>();
  let left = maxLines;
  for (const { path, index, base, cost } of nearestFirst) {
    const open = taken.get(path);
    const price = cost + (open === undefined ? linesOf(base.header) : 0);
    if (price > left) continue;
    left -= price;
    taken.set(path, (open ?? new Set()).add(index));
  }
  return new Map(
    files.flatMap(({ path, base }) => {
      const indexes = taken.get(path);
      if (indexes === undefined) return [];
      const shown = base.hunks.filter((_, index) => indexes.has(index)).map(({ text }) => text);
      const text = [base.header, ...shown].join("\n");
      return [[path, { text, left: base.hunks.length - shown.length }] as const];
    }),
  );
}
