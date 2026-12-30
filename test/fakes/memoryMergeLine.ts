import type { Clock } from "../../src/core/types.js";
import type { Behind, LineEntry, MergeLineStore } from "../../src/pipeline/ordering/line.js";

interface Row {
  readonly base: string;
  readonly head: string;
  readonly since: number;
  /** Since when it holds the others back, and the number of that turn. */
  readonly from: readonly [at: number, turn: number];
  /** Order of joining, for those that joined at the same time. */
  readonly turn: number;
  readonly paths: readonly string[] | null;
  readonly behind?: Behind;
}

const repoOf = (threadKey: string): string => threadKey.replace(/#[0-9]+/u, "");

/** The merge line in memory. It passes the same suite as the one on Postgres. */
export class MemoryMergeLine implements MergeLineStore {
  readonly rows = new Map<string, Row>();
  /** What a person set: 0 is next, a position counts from 1, null is not now. */
  readonly given = new Map<string, number | null>();
  private readonly lost = new Map<string, string>();
  private turns = 0;

  constructor(private readonly clock: Pick<Clock, "now">) {}

  join(...[threadKey, at]: Parameters<MergeLineStore["join"]>): Promise<readonly LineEntry[]> {
    const now = this.clock.now().getTime();
    const known = this.rows.get(threadKey);
    const fresh = () => [now, (this.turns += 1)] as const;
    const place =
      known?.base === at.base
        ? { since: known.since, turn: known.turn, from: known.behind ? fresh() : known.from }
        : { since: now, turn: (this.turns += 1), from: fresh() };
    this.lost.delete(threadKey);
    this.rows.set(threadKey, { ...at, ...place });
    const earlier = [...this.rows]
      .filter(([key, row]) => repoOf(key) === repoOf(threadKey) && row.base === at.base)
      .map(([key, row]) => [key, row, this.given.get(key) ?? Infinity] as const)
      .filter(([, row, rank]) => {
        const own = this.given.get(threadKey) ?? Infinity;
        return rank < own || (rank === own && row.turn < place.turn);
      })
      .sort(([, a, x], [, b, y]) => (x === y ? a.turn - b.turn : x - y))
      .map(([key, { paths, head, from, behind }]) => ({
        ...{ threadKey: key, paths, head, waits: behind !== undefined },
        ...{ heldForMs: now - from[0], turn: String(from[1]) },
      }));
    return Promise.resolve(earlier);
  }

  wait(threadKey: string, behind: Behind): Promise<boolean> {
    const row = this.rows.get(threadKey);
    const front = this.rows.get(behind.threadKey);
    const together = repoOf(threadKey) === repoOf(behind.threadKey) && row?.base === front?.base;
    if (row === undefined || front === undefined || !together) return Promise.resolve(false);
    this.rows.set(threadKey, { ...row, behind, paths: behind.paths });
    return Promise.resolve(true);
  }

  forgetPaths(threadKey: string): Promise<void> {
    const row = this.rows.get(threadKey);
    if (row !== undefined) this.rows.set(threadKey, { ...row, paths: null });
    return Promise.resolve();
  }

  drop(...[, seen, skipped]: Parameters<MergeLineStore["drop"]>): Promise<boolean> {
    const row = this.rows.get(seen.threadKey);
    if (row === undefined || String(row.from[1]) !== seen.turn) {
      return Promise.resolve(false);
    }
    this.rows.delete(seen.threadKey);
    if (skipped) {
      this.lost.set(seen.threadKey, seen.turn);
      if (this.given.get(seen.threadKey) !== null) this.given.delete(seen.threadKey);
    }
    return Promise.resolve(true);
  }

  skipped(threadKey: string): Promise<string | null> {
    return Promise.resolve(this.lost.get(threadKey) ?? null);
  }

  notNow(threadKey: string): Promise<boolean> {
    return Promise.resolve(this.given.get(threadKey) === null);
  }

  leave(threadKey: string): Promise<boolean> {
    this.lost.delete(threadKey);
    return Promise.resolve(this.rows.delete(threadKey));
  }

  behind(threadKey: string): ReturnType<MergeLineStore["behind"]> {
    const waiting = [...this.rows].filter(([, row]) => row.behind?.threadKey === threadKey);
    return Promise.resolve(waiting.map(([key, { head }]) => ({ threadKey: key, head })));
  }
}
