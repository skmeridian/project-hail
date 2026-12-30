import type { BuildOrder } from "./buildItems.js";
import type { Db, Queryable } from "./db.js";
import { lockRuntimeKey, writeRuntimeKey } from "./runtimeConfig.js";
import { SITE_TREE_KEY, parseSiteTree } from "./siteTree.js";
import type { StoredSiteChange } from "./siteTree.js";

export type SiteChangeState = "waiting" | "applied" | "refused";
export interface SiteChangeResult {
  readonly id: string;
  readonly state: SiteChangeState;
  readonly reason: string | null;
  readonly account: string | null;
  readonly appliedRevision: number | null;
  readonly receivedAt: Date;
  readonly settledAt: Date | null;
}
export interface SiteChangeSettlement {
  readonly state: "applied" | "refused";
  readonly reason: string | null;
  readonly account: string | null;
  readonly appliedRevision: number | null;
}
interface ChangeRow {
  readonly id: string;
  readonly raw: string;
  readonly signature: string;
  readonly received_at: Date;
  readonly state: SiteChangeState;
  readonly reason: string | null;
  readonly account: string | null;
  readonly applied_revision: string | number | null;
  readonly settled_at: Date | null;
}
const resultOf = (row: ChangeRow): SiteChangeResult => ({
  id: row.id,
  state: row.state,
  reason: row.reason,
  account: row.account,
  appliedRevision: row.applied_revision === null ? null : Number(row.applied_revision),
  receivedAt: row.received_at,
  settledAt: row.settled_at,
});

/** A place in the line that a person gives an issue. Null: the automatic one. */
type GivenOrder = Pick<BuildOrder, "kind" | "position"> | null;

/** An issue or pull request to move: what the person saw, and where it goes. */
export type Moved = {
  readonly seen: GivenOrder;
  readonly to: GivenOrder;
} & (
  | { readonly issue: { readonly forge: string; readonly repoId: string; readonly number: number } }
  | { readonly threadKey: string }
);
/** A pull request that has to look at its place again. */
export interface Woken {
  readonly threadKey: string;
  readonly head: string;
}
interface Place {
  readonly table: "build_item" | "thread";
  readonly where: string;
  readonly finished: string;
  readonly key: readonly [string, string, number];
}
/** Where the order of one is kept. Both statements take the key as $1 to $3. */
const placeOf = (moved: Moved): Place =>
  "issue" in moved
    ? {
        table: "build_item",
        where: "forge = $1 AND repo_id = $2 AND issue = $3",
        finished: "state IN ('done', 'stopped')",
        key: [moved.issue.forge, moved.issue.repoId, moved.issue.number],
      }
    : {
        table: "thread",
        where: "thread_key = $1 AND $2 = '' AND $3 = 0",
        finished: "closed_at IS NOT NULL",
        key: [moved.threadKey, "", 0],
      };

/** The changes that people made on the website, as they came, and what became of them. */
export class PgSiteChangeStore {
  constructor(private readonly db: Db) {}

  async keep(id: string, raw: string, signature: string): Promise<boolean> {
    return this.db.retry("replay-safe", () =>
      this.db.transaction(async (tx) => {
        await tx.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('hail.site_change.queue', 0))",
        );
        const known = await tx.query<{ id: string }>("SELECT id FROM site_change WHERE id = $1", [
          id,
        ]);
        if (known.rows.length > 0) return false;
        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO site_change (id, raw, signature)
         SELECT $1::uuid, $2, $3 WHERE (SELECT count(*) FROM site_change WHERE state = 'waiting') < 200
         ON CONFLICT (id) DO NOTHING RETURNING id`,
          [id, raw, signature],
        );
        return inserted.rows.length > 0;
      }),
    );
  }

  async waiting(limit: number): Promise<
    readonly {
      readonly id: string;
      readonly raw: string;
      readonly signature: string;
      readonly receivedAt: Date;
    }[]
  > {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<ChangeRow>(
        `SELECT id, raw, signature, received_at, state, reason, account, applied_revision, settled_at
       FROM site_change WHERE state = 'waiting' ORDER BY received_at, id LIMIT $1`,
        [bounded],
      ),
    );
    return rows.map(({ id, raw, signature, received_at }) => ({
      id,
      raw,
      signature,
      receivedAt: received_at,
    }));
  }

  /**
   * Makes `changes` the stored list and settles the row, both or neither.
   *
   * @returns the new revision. `changed-meanwhile`: the list is not the one the
   *   change was judged against any more. `settled`: somebody was faster.
   */
  async apply(
    id: string,
    next: {
      readonly revision: number;
      readonly account: string;
      readonly changes: readonly StoredSiteChange[];
    },
  ): Promise<number | "changed-meanwhile" | "settled"> {
    const { account, changes } = next;
    return this.db.retry("no-replay", () =>
      this.db.transaction(async (tx) => {
        const old = await lockRuntimeKey(tx, SITE_TREE_KEY);
        const read = parseSiteTree(old);
        const present =
          read.state === "none" ? 0 : read.state === "tree" ? read.tree.revision : null;
        if (present !== next.revision) return "changed-meanwhile";
        const appliedRevision = present + 1;
        const settlement = { state: "applied", reason: null, account, appliedRevision } as const;
        if (!(await this.settle(tx, id, settlement))) return "settled";
        const value = {
          ...{ version: 1, revision: appliedRevision },
          changes: changes.map((change) => ({ ...change })),
        };
        await writeRuntimeKey(tx, SITE_TREE_KEY, old, value, account);
        return appliedRevision;
      }),
    );
  }

  /**
   * Moves issues and pull requests in the line and settles the row, all or
   * nothing. Only the order is written: the revision of an issue stays, so
   * that an agent at work on it can still store what it made.
   *
   * @returns the pull requests that have to look at their place again, or why
   *   not, of the first one that is not as the person saw it.
   */
  async applyOrder(
    id: string,
    { account, moved }: { readonly account: string; readonly moved: readonly Moved[] },
  ): Promise<
    { readonly wake: readonly Woken[] } | "settled" | "not-found" | "finished" | "changed-meanwhile"
  > {
    // Always in the same order, so that two of them never wait for each other.
    const sorted = moved
      .map((one) => ({ ...one, place: placeOf(one), name: JSON.stringify(placeOf(one).key) }))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    return this.db.retry("no-replay", () =>
      this.db.transaction(async (tx) => {
        for (const { place, seen } of sorted) {
          const { rows } = await tx.query<{
            readonly finished: boolean;
            readonly order_kind: string | null;
            readonly order_position: number | null;
          }>(
            `SELECT ${place.finished} AS finished, order_kind, order_position FROM ${place.table}
              WHERE ${place.where} FOR UPDATE`,
            [...place.key],
          );
          const [row] = rows;
          if (row === undefined) return "not-found";
          if (row.finished) return "finished";
          if (row.order_kind !== (seen?.kind ?? null)) return "changed-meanwhile";
          if (row.order_position !== (seen?.position ?? null)) return "changed-meanwhile";
        }
        const settlement = { reason: null, account, appliedRevision: null } as const;
        if (!(await this.settle(tx, id, { state: "applied", ...settlement }))) return "settled";
        for (const { place, to } of sorted) {
          await tx.query(
            `UPDATE ${place.table}
                SET order_kind = $4, order_position = $5, ordered_by = $6,
                    ordered_at = CASE WHEN $4::text IS NULL THEN NULL ELSE now() END
              WHERE ${place.where}`,
            [...place.key, to?.kind ?? null, to?.position ?? null, to === null ? null : account],
          );
        }
        // Whoever is in line there may be behind another one now.
        const { rows } = await tx.query<Woken>(
          `SELECT t.thread_key AS "threadKey", t.head_sha AS head FROM thread t
            WHERE t.head_sha IS NOT NULL AND t.closed_at IS NULL AND (t.thread_key = ANY ($1::text[])
              OR EXISTS (SELECT 1 FROM thread m, effect e
                WHERE m.thread_key = ANY ($1::text[]) AND m.repo = t.repo AND m.forge = t.forge
                  AND e.thread_key = t.thread_key AND e.kind = 'merge-line' AND e.detail ? 'since'))
            ORDER BY t.thread_key`,
          [sorted.flatMap((one) => ("threadKey" in one ? [one.threadKey] : []))],
        );
        return { wake: rows };
      }),
    );
  }

  /** @returns false when the row waits no more. */
  async turnDown(id: string, reason: string, account: string | null): Promise<boolean> {
    const settlement = { state: "refused", reason, account, appliedRevision: null } as const;
    return this.db.retry("replay-safe", () => this.settle(this.db, id, settlement));
  }

  async settle(tx: Queryable, id: string, settlement: SiteChangeSettlement): Promise<boolean> {
    const { rows } = await tx.query<{ id: string }>(
      `UPDATE site_change SET state = $2, reason = $3, account = $4, applied_revision = $5, settled_at = now()
       WHERE id = $1 AND state = 'waiting' RETURNING id`,
      [id, settlement.state, settlement.reason, settlement.account, settlement.appliedRevision],
    );
    return rows.length > 0;
  }

  async settled(since: Date): Promise<readonly SiteChangeResult[]> {
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<ChangeRow>(
        `SELECT id, raw, signature, received_at, state, reason, account, applied_revision, settled_at
       FROM site_change WHERE state <> 'waiting' AND settled_at >= $1 ORDER BY settled_at, id`,
        [since],
      ),
    );
    return rows.map(resultOf);
  }
}
