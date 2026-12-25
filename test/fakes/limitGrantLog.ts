import type {
  GrantUseRecord,
  LimitGrantLog,
  StoredLimitGrant,
} from "../../src/pipeline/stores/limitGrants.js";

/** The part of {@link LimitGrantLog} the governor uses, in memory. `add` stands in for the `extend` command. */
export class MemoryLimitGrantLog implements Pick<LimitGrantLog, "list" | "use"> {
  readonly rows: StoredLimitGrant[] = [];

  add(threadKey: string, commentId: string, head: string, grantedAt: Date): void {
    const grantedBy = { id: "1001", login: "alice" };
    this.rows.push({ threadKey, commentId, head, grantedBy, grantedAt, use: null });
  }

  list(threadKey: string): Promise<StoredLimitGrant[]> {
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
