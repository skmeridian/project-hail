/** What people asked for on the website, and how to take it back. Pure. */
import type { StatusSnapshot } from "../core/statusSnapshot.js";
import { isMessageText } from "./changeMessage.js";
import type { ChangeEntry, OrderEntry } from "./changeMessage.js";
import { isOver, orderedEntry, samePlace } from "./placePage.js";
import type { SiteFacts } from "./wire.js";

/** A change as the site keeps it for thirty days. `raw`: the signed text. `before`: what the person saw, as JSON. */
export interface KeptRow {
  readonly id: string;
  readonly account: string;
  readonly at: Date;
  readonly raw: string;
  readonly before: string | null;
  readonly state: "waiting" | "received" | "applied" | "refused";
  readonly reason: string | null;
  readonly settledAt: Date | null;
}
/** What counted for a setting when a person asked for the change. */
export interface Seen {
  readonly value: unknown;
  readonly until: string | null;
  /** Set on the website at this very place, not taken from the file or from all repositories. */
  readonly own: boolean;
}
/** A change of one setting, or of one place in the line. The site never asks for more than one at a time. */
export interface PastChange extends Omit<KeptRow, "raw" | "before"> {
  readonly entry: ChangeEntry | OrderEntry;
  readonly before: Seen | null;
}

/** Those that can be read, newest first. */
export function pastChanges(rows: readonly KeptRow[]): readonly PastChange[] {
  return rows
    .flatMap(({ raw, before, ...row }): PastChange[] => {
      if (!isMessageText(raw)) return [];
      const message = JSON.parse(raw) as {
        readonly set?: readonly ChangeEntry[];
        readonly order?: readonly OrderEntry[];
      };
      const [entry, ...more] = message.set ?? message.order ?? [];
      if (entry === undefined || more.length > 0) return [];
      // This site wrote it next to the message, in one go.
      const [seen = null] = JSON.parse(before ?? "[]") as readonly Seen[];
      return [{ ...row, entry, before: seen }];
    })
    .sort((a, b) => b.at.getTime() - a.at.getTime());
}

/**
 * What to ask for so that it is as before. Null: nothing can be taken back,
 * because a later change counts by now, or none of the website does any more.
 */
export function undoOf(
  change: PastChange,
  all: readonly PastChange[],
  { facts, snapshot }: { readonly facts: SiteFacts; readonly snapshot: StatusSnapshot },
  now: Date,
): ChangeEntry | OrderEntry | null {
  const { id, before, entry } = change;
  const applied = all.filter(({ state }) => state === "applied");
  if ("kind" in entry) {
    const { repo, kind, number, to, seen } = entry;
    const last = applied.find(
      ({ entry: one }) =>
        "kind" in one && one.repo === repo && one.kind === kind && one.number === number,
    );
    const current = orderedEntry(snapshot, entry);
    // Moved again since, by anybody, or nothing left to move: then this is not what counts.
    if (last?.id !== id || current === undefined || isOver(current)) return null;
    return samePlace(current.order, to) ? { repo, kind, number, seen: to, to: seen } : null;
  }
  const { path, repo } = entry;
  const isHere = (one: { readonly path: string; readonly repo: string | null }): boolean =>
    one.path === path && one.repo === repo;
  const last = applied.find(({ entry: one }) => !("kind" in one) && isHere(one));
  if (last?.id !== id || before === null) return null;
  const { value, until, own } = before;
  // A value whose time is over would not count any more either.
  if (own && (until === null || Date.parse(until) > now.getTime()))
    return { repo, path, value, until };
  const ofWebsite = facts.settings.some((fact) => isHere(fact) && fact.source === "website");
  return ofWebsite ? { repo, path, remove: true, until: null } : null;
}
