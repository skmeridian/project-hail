import type { Queryable } from "./db.js";

/** One pause of an account at a code host, as every process on this database sees it. */
export interface ForgePause {
  /** Base URL of the API. */
  readonly forge: string;
  /** The account or installation that was refused. Public ids only, never a credential. */
  readonly holder: string;
  /** What is paused: a request bucket, or one of the tracker's keys for more than one bucket. */
  readonly bucket: string;
  readonly scope: "primary" | "secondary";
  /** Time until the pause ends; not positive when it has ended. A duration, because clocks of hosts differ. */
  readonly leftMs: number;
}

/** The pauses that all processes on one database share. */
export interface ForgePauseStore {
  /**
   * Every pause that lasts, or that ended less than `endedWithinMs` ago. One
   * that would last longer than `longestMs` from now is shortened to that, for
   * every process.
   */
  read(endedWithinMs: number, longestMs: number): Promise<ForgePause[]>;
  /** Records a pause. One on record that ends later stays as it is. */
  extend(pause: ForgePause): Promise<void>;
}

/**
 * {@link ForgePauseStore} on Postgres. Requires `migrations/230_forge_pause.sql`.
 *
 * Invariants:
 * - A new refusal only makes a pause longer, whoever writes last. Times are
 *   those of the database's clock.
 * - A pause that is too long is shortened in the table and not only in the
 *   answer, or it would begin anew with each reading and never end.
 */
export class PgForgePauses implements ForgePauseStore {
  constructor(private readonly db: Queryable) {}

  async read(endedWithinMs: number, longestMs: number): Promise<ForgePause[]> {
    const { rows } = await this.db.query<Omit<ForgePause, "leftMs"> & { left_ms: number }>(
      `WITH cut AS (
         UPDATE forge_pause SET blocked_until = now() + make_interval(secs => $2)
         WHERE blocked_until > now() + make_interval(secs => $2)
       )
       SELECT forge, holder, bucket, scope,
              least(extract(epoch FROM blocked_until - now()), $2)::float8 * 1000 AS left_ms
       FROM forge_pause WHERE blocked_until > now() - make_interval(secs => $1)`,
      [endedWithinMs / 1000, longestMs / 1000],
    );
    return rows.map(({ left_ms: leftMs, ...pause }) => ({ ...pause, leftMs }));
  }

  async extend({ forge, holder, bucket, scope, leftMs }: ForgePause): Promise<void> {
    await this.db.query(
      `INSERT INTO forge_pause AS known (forge, holder, bucket, scope, blocked_until)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
       ON CONFLICT (forge, holder, bucket) DO UPDATE
         SET scope = excluded.scope, blocked_until = excluded.blocked_until
         WHERE known.blocked_until < excluded.blocked_until`,
      [forge, holder, bucket, scope, leftMs / 1000],
    );
  }
}
