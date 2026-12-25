import type { PollCursorStore, RepoCursor, StoredCursor } from "../../src/pipeline/poll/index.js";

/**
 * In-memory `PollCursorStore` with real compare-and-set on the revision.
 * Cursors pass through JSON on the way in, as they would through a `jsonb`
 * column, so a cursor that does not survive that round trip fails a test.
 */
export class MemoryPollCursorStore implements PollCursorStore {
  /** Number of successful writes. */
  saves = 0;
  private readonly rows = new Map<string, { json: string; revision: number }>();

  load(repoKey: string): Promise<StoredCursor | null> {
    const row = this.rows.get(repoKey);
    if (row === undefined) return Promise.resolve(null);
    return Promise.resolve({ cursor: JSON.parse(row.json) as RepoCursor, revision: row.revision });
  }

  save(repoKey: string, cursor: RepoCursor, expectedRevision: number | null): Promise<boolean> {
    const current = this.rows.get(repoKey)?.revision ?? null;
    if (current !== expectedRevision) return Promise.resolve(false);
    this.rows.set(repoKey, { json: JSON.stringify(cursor), revision: (current ?? 0) + 1 });
    this.saves += 1;
    return Promise.resolve(true);
  }
}
