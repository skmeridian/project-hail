import type { BuildItem, BuildPartProgress } from "../../core/buildItems.js";
import { judgeParts } from "./judgeAttempt.js";
import type { PartLink } from "./judgeAttempt.js";

/** How far a split has come, by the rows of its parts. */
export type SplitProgress =
  | { readonly kind: "done" }
  /** One part ended without its work, and every part before it is done. */
  | { readonly kind: "stopped"; readonly part: number; readonly done: readonly number[] }
  | {
      readonly kind: "going";
      /** Numbers of the parts whose work is done. */
      readonly done: readonly number[];
      /** The issue that may be planned now, or null when one is at work. */
      readonly start: number | null;
      /** A part that ended without its work while one before it goes on, or null. Those behind it do not start. */
      readonly stop: number | null;
    };

/** The parts that the newest round of a split asked for, in order. */
export function partsOfRound({
  parts,
  round,
}: Pick<BuildItem, "parts" | "round">): readonly BuildPartProgress[] {
  return parts.filter((part) => part.round === round).sort((a, b) => a.number - b.number);
}

type PartRow = Pick<BuildItem, "issue" | "state" | "pullNumber" | "pullState">;

/** Null: the part has no row yet, so nothing is known about it. */
function linkOf(part: BuildPartProgress, rows: readonly PartRow[]): PartLink | null {
  const child = rows.find(({ issue }) => issue === part.issue);
  if (part.issue === null || (child === undefined && !part.done)) return null;
  const said = <T>(value: T) => ({ ok: true as const, value });
  // One that was merged into another branch is stopped, not done.
  const done = part.done || child?.state === "done";
  return {
    number: part.issue,
    ...{ built: said(false), merged: said(done), nothingLeft: said(false) },
    failed: said(!done && child?.state === "stopped"),
    planOnBaseMove: said({ outcome: "keep", reason: "Nothing is planned yet." }),
    result: said("none"),
  };
}

/** Decides from what is stored about the parts. A part without a row neither ends nor starts anything. */
export function splitProgress(
  row: Pick<BuildItem, "parts" | "round">,
  rows: readonly PartRow[],
): SplitProgress {
  const parts = partsOfRound(row);
  const links: PartLink[] = [];
  for (const part of parts) {
    const link = linkOf(part, rows);
    // What comes behind a gap waits for the gap.
    if (link === null) break;
    links.push(link);
  }
  const rulings = judgeParts(links);
  const numberOf = (issue: number): number =>
    parts.find((part) => part.issue === issue)?.number ?? 0;
  const stopped = rulings.find(({ outcome }) => outcome === "stop");
  const done = rulings.filter(({ outcome }) => outcome === "done").map((r) => numberOf(r.number));
  const stop = stopped === undefined ? null : numberOf(stopped.number);
  if (stop !== null && parts.every(({ number }) => number >= stop || done.includes(number)))
    return { kind: "stopped", part: stop, done };
  if (parts.length > 0 && done.length === parts.length) return { kind: "done" };
  const next = rulings.find(({ outcome }) => outcome === "build")?.number;
  const waits = rows.some(({ issue, state }) => issue === next && state === "waiting");
  return { kind: "going", done, start: next !== undefined && waits ? next : null, stop };
}
