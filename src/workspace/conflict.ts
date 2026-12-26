/**
 * Reading conflict markers. Pure: text in, answers out.
 *
 * The host merges two full commit ids, so git's own marker lines name them.
 * That is what makes a marker recognisable even where the repository changed
 * the length of its markers, and even in a file about conflict markers.
 */

/** The two commits a merge was made of. */
export interface MergedPair {
  readonly ours: string;
  readonly theirs: string;
}

const lines = (text: string): string[] => text.split(/\r?\n/u);

/** The length of git's markers in a file it merged, or null when the file holds none. */
function markerSize(merged: string, { theirs }: MergedPair): number | null {
  for (const line of lines(merged)) {
    if (line.startsWith(">") && line.includes(theirs)) return /^>+/u.exec(line)?.[0].length ?? null;
  }
  return null;
}

/**
 * How many of git's marker lines are in `merged` and no longer in `result`.
 * They were never a line of either side, so their removal removes nothing.
 * The line between the sides names no commit; no more of them are counted
 * than there were conflicts, so a line that only looks like one still counts.
 */
export function countRemovedMarkers(merged: string, result: string, pair: MergedPair): number {
  const size = markerSize(merged, pair);
  if (size === null) return 0;
  const [before, after] = [lines(merged), lines(result)];
  const gone = (sign: string, commit: string): number => {
    const marker = commit === "" ? sign.repeat(size) : `${sign.repeat(size)} ${commit}`;
    const count = (text: readonly string[]) => text.filter((line) => line === marker).length;
    return Math.max(0, count(before) - count(after));
  };
  const [opening, closing] = [gone("<", pair.ours), gone(">", pair.theirs)];
  return opening + closing + Math.min(gone("=", ""), opening, closing);
}

/**
 * Whether a resolved file still holds a conflict marker.
 *
 * Invariant: a line that names one of the merged commits after a marker is
 * always one. A bare marker line counts when the file has more of its kind
 * than either side had, so a document that shows markers is not refused.
 */
export function holdsMarkers(
  resolved: string,
  files: { readonly merged: string; readonly sides: readonly string[] },
  pair: MergedPair,
): boolean {
  const result = lines(resolved);
  const named = (line: string): boolean =>
    /^(?:<+|>+|\|+) /u.test(line) && (line.includes(pair.ours) || line.includes(pair.theirs));
  if (result.some(named)) return true;
  const size = markerSize(files.merged, pair) ?? 7;
  return ["<", "=", ">", "|"].some((sign) => {
    const marker = sign.repeat(size);
    const count = (text: readonly string[]): number =>
      text.filter((line) => line === marker || (sign !== "=" && line.startsWith(`${marker} `)))
        .length;
    return count(result) > Math.max(0, ...files.sides.map((side) => count(lines(side))));
  });
}
