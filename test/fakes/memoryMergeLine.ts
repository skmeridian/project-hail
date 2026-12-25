import type { MergeLineStore } from "../../src/pipeline/ordering/mergeLine.js";
import type { LineEntry } from "../../src/pipeline/ordering/turn.js";
import type { FakeClock } from "./clock.js";

interface Row {
  readonly base: string;
  readonly paths: readonly string[] | null;
  readonly since: number;
  readonly order: number;
}

/** An in-memory merge line on a manual clock. */
export class MemoryMergeLine implements MergeLineStore {
  readonly rows = new Map<string, Row>();
  private joined = 0;

  constructor(private readonly clock: FakeClock) {}

  join(
    threadKey: string,
    base: string,
    paths: readonly string[] | null,
  ): Promise<readonly LineEntry[]> {
    const now = this.clock.now().getTime();
    const known = this.rows.get(threadKey);
    const place = known?.base === base ? known : { since: now, order: (this.joined += 1) };
    const me = { base, paths, since: place.since, order: place.order };
    this.rows.set(threadKey, me);
    const repo = (key: string): string => key.replace(/#\d+/u, "");
    const earlier = [...this.rows]
      .filter(([key, row]) => repo(key) === repo(threadKey) && row.base === base)
      .filter(([, row]) => row.order < me.order)
      .sort(([, a], [, b]) => a.order - b.order);
    return Promise.resolve(
      earlier.map(([key, row]) => ({
        threadKey: key,
        paths: row.paths,
        readyForMs: now - row.since,
      })),
    );
  }

  leave(threadKey: string): Promise<void> {
    this.rows.delete(threadKey);
    return Promise.resolve();
  }
}
