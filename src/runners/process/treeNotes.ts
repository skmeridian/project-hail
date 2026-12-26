import type { ProcessNote } from "../types.js";
import type { ProcessRow } from "./tree.js";

/** The most processes noted of one tree. */
export const MAX_PROCESS_NOTES = 40;

/**
 * A process and its descendants as a list for a log, parents before children.
 * Pure. `descendants` are the ids that belong to the tree; one whose parent is
 * gone is listed directly under the root.
 */
export function noteTree(
  rows: readonly ProcessRow[],
  root: number,
  descendants: ReadonlySet<number>,
): ProcessNote[] {
  const left = new Map(
    rows.filter(({ pid }) => pid === root || descendants.has(pid)).map((row) => [row.pid, row]),
  );
  const notes: ProcessNote[] = [];
  const visit = (row: ProcessRow, depth: number): void => {
    // Taken out first, so rows that name each other as parent end the walk.
    if (!left.delete(row.pid)) return;
    notes.push({ name: row.name ?? "unknown", cpuMs: row.cpuMs ?? null, depth });
    for (const child of [...left.values()]) if (child.ppid === row.pid) visit(child, depth + 1);
  };
  const top = left.get(root);
  if (top !== undefined) visit(top, 0);
  const orphans = [...left.values()].filter(({ ppid }) => !left.has(ppid));
  for (const row of [...orphans, ...left.values()]) visit(row, 1);
  return notes.slice(0, MAX_PROCESS_NOTES);
}
