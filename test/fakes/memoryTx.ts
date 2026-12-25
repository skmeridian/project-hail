import type { Queryable } from "../../src/core/db.js";

/**
 * The transaction an in-memory store hands to an ingest admission. It runs
 * no SQL; a fake that writes "through" it registers how to take the write
 * back, and {@link inMemoryTransaction} runs those when the transaction
 * fails. That is the one property of a real transaction the fakes mirror:
 * what was written inside is kept only when the whole thing succeeded.
 */
export class MemoryTx implements Queryable {
  private readonly undo: (() => void)[] = [];

  query(): Promise<never> {
    return Promise.reject(new Error("an in-memory transaction runs no SQL"));
  }

  /** Registers how to undo one write made inside this transaction. */
  onRollback(undo: () => void): void {
    this.undo.push(undo);
  }

  /** Undoes every registered write, newest first. */
  rollback(): void {
    for (const undo of this.undo.reverse()) undo();
    this.undo.length = 0;
  }
}

/** Runs `fn` with a fresh {@link MemoryTx}; when it throws or rejects, every write registered on it is undone. */
export async function inMemoryTransaction<T>(fn: (tx: MemoryTx) => Promise<T> | T): Promise<T> {
  const tx = new MemoryTx();
  try {
    return await fn(tx);
  } catch (err) {
    tx.rollback();
    throw err;
  }
}
