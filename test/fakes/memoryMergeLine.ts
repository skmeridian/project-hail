import type { Clock } from "../../src/core/types.js";
import type { Behind, LineEntry, MergeLineStore } from "../../src/pipeline/ordering/line.js";

interface Row {
  readonly base: string;
  readonly head: string;
  readonly since: number;
  /** Order of joining, for those that joined at the same time. */
  readonly turn: number;
  readonly paths: readonly string[] | null;
  readonly behind?: Behind;
}

const repoOf = (threadKey: string): string => threadKey.replace(/#[0-9]+/u, "");

/** The merge line in memory. It passes the same suite as the one on Postgres. */
export class MemoryMergeLine implements MergeLineStore {
  readonly rows = new Map<string, Row>();
  private turns = 0;

  constructor(private readonly clock: Pick<Clock, "now">) {}

  join(...[threadKey, at]: Parameters<MergeLineStore["join"]>): Promise<readonly LineEntry[]> {
    const now = this.clock.now().getTime();
    const known = this.rows.get(threadKey);
    const place =
      known?.base === at.base
        ? { since: known.since, turn: known.turn }
        : { since: now, turn: (this.turns += 1) };
    this.rows.set(threadKey, { ...at, ...place });
    const earlier = [...this.rows]
      .filter(([key, row]) => repoOf(key) === repoOf(threadKey) && row.base === at.base)
      .filter(([, row]) => row.turn < place.turn)
      .sort(([, a], [, b]) => a.turn - b.turn)
      .map(([key, { paths, since }]) => ({ threadKey: key, paths, readyForMs: now - since }));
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

  leave(threadKey: string): Promise<boolean> {
    return Promise.resolve(this.rows.delete(threadKey));
  }

  behind(threadKey: string): ReturnType<MergeLineStore["behind"]> {
    const waiting = [...this.rows].filter(([, row]) => row.behind?.threadKey === threadKey);
    return Promise.resolve(waiting.map(([key, { head }]) => ({ threadKey: key, head })));
  }
}
