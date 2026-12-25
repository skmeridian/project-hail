import type {
  GrantUseRecord,
  LimitGrantLog,
  StoredGrant,
} from "../../src/pipeline/limits/storeGovernor.js";

/** In-memory {@link LimitGrantLog}. `add` stands in for the `extend` command. */
export class MemoryLimitGrantLog implements LimitGrantLog {
  readonly rows: StoredGrant[] = [];

  add(threadKey: string, commentId: string, head: string, grantedAt: Date): void {
    const grantedBy = { id: "1001", login: "alice" };
    this.rows.push({ threadKey, commentId, head, grantedBy, grantedAt, use: null });
  }

  list(threadKey: string): Promise<readonly StoredGrant[]> {
    return Promise.resolve(this.rows.filter((row) => row.threadKey === threadKey));
  }

  use(threadKey: string, commentId: string, record: GrantUseRecord): Promise<boolean> {
    const at = this.rows.findIndex(
      (row) => row.threadKey === threadKey && row.commentId === commentId && row.use === null,
    );
    const row = this.rows[at];
    if (row === undefined) return Promise.resolve(false);
    this.rows[at] = { ...row, use: record };
    return Promise.resolve(true);
  }
}
