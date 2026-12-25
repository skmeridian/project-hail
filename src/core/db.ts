import { setTimeout as delay } from "node:timers/promises";

import pg from "pg";

import { classifyDbError } from "./dbErrors.js";
import { TransientError } from "./types.js";

/** A value that may be bound to a statement parameter. JSON is passed as text and cast in SQL. */
export type SqlParam =
  string | number | boolean | null | Date | readonly string[] | readonly number[] | Uint8Array;

/** Rows returned by a statement and the number of rows it affected. */
export interface QueryResult<R> {
  readonly rows: R[];
  readonly rowCount: number;
}

/** Anything that can run one parameterised statement: the pool, or a transaction. */
export interface Queryable {
  /**
   * Runs one statement. Values travel only as parameters; SQL text is never
   * built from data. The row type is the caller's description of its own
   * column list.
   */
  query<R extends object = Record<string, unknown>>(
    text: string,
    params?: readonly SqlParam[],
  ): Promise<QueryResult<R>>;
}

/**
 * Whether an operation may be sent again after a connection loss that leaves
 * its fate unknown. `replay-safe` means a second application changes nothing
 * (it is idempotent, fenced, or keyed); `no-replay` means it could apply twice
 * and is therefore never re-sent blind.
 */
export type ReplaySafety = "replay-safe" | "no-replay";

/** How connection-class failures are retried. */
export interface DbRetryPolicy {
  /** Total tries, including the first. */
  readonly attempts: number;
  /** Pause between tries. */
  readonly delayMs: number;
  /** Waits between tries; injected so tests never sleep. */
  readonly sleep: (ms: number) => Promise<void>;
}

/** The default retry policy: a short outage is ridden out, a long one surfaces as transient. */
export const DEFAULT_DB_RETRY: DbRetryPolicy = {
  attempts: 6,
  delayMs: 2_000,
  sleep: (ms) => delay(ms).then(() => undefined),
};

/**
 * Runs `fn`, retrying only connection-class failures.
 *
 * - A failure that proves the statement never ran is always retried.
 * - A failure that leaves the statement's fate unknown is retried only for a
 *   `replay-safe` operation. `fn` receives the try number (1 for the first) so
 *   a replay can first look for the effect of the earlier try.
 * - Any other error is re-thrown untouched and at once.
 *
 * When connection trouble outlasts the policy, or an unsafe replay is
 * refused, the result is a `TransientError` carrying the cause, so the worker
 * retries the whole job with backoff instead of repeating one statement.
 */
export async function withDbRetry<T>(
  safety: ReplaySafety,
  fn: (attempt: number) => Promise<T>,
  policy: DbRetryPolicy = DEFAULT_DB_RETRY,
): Promise<T> {
  const attempts = Math.max(1, Math.floor(policy.attempts));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      const errorClass = classifyDbError(err);
      if (errorClass === "other") throw err;
      if (errorClass === "ambiguous" && safety === "no-replay") {
        throw new TransientError(
          "database connection lost during a write that cannot be replayed safely",
          { cause: err },
        );
      }
      if (attempt >= attempts) {
        throw new TransientError(`database unavailable after ${String(attempt)} attempts`, {
          cause: err,
        });
      }
      await policy.sleep(policy.delayMs);
    }
  }
}

/**
 * The database boundary every store is written against. Nothing outside this
 * module touches the driver, so stores can be exercised with any
 * implementation of this interface.
 */
export interface Db extends Queryable {
  /** The most connections it opens at once, where it knows. Work that holds one while using another needs two. */
  readonly maxConnections?: number;
  /**
   * Runs `fn` in one transaction on one connection: commit when it resolves,
   * roll back when it throws. Nothing `fn` did is visible unless it committed.
   */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /** {@link withDbRetry} with this database's policy. The retry is always explicit at the call site. */
  retry<T>(safety: ReplaySafety, fn: (attempt: number) => Promise<T>): Promise<T>;
  /** Closes every connection. The object is unusable afterwards. */
  close(): Promise<void>;
}

/** Options for {@link connectDb}. */
export interface ConnectOptions {
  /** Postgres connection string. Never logged. */
  readonly connectionString: string;
  /**
   * Schema to resolve unqualified names in. Omitted means the role's default.
   * Lets one database hold isolated installations (and isolated test runs).
   */
  readonly schema?: string;
  /** Upper bound on pooled connections. Small for serverless, larger for a busy worker. */
  readonly maxConnections?: number;
  /** A connect attempt that takes longer fails instead of hanging the caller. */
  readonly connectTimeoutMs?: number;
  /** Idle connections are closed after this long so a run-once process can exit. */
  readonly idleTimeoutMs?: number;
  readonly retry?: Partial<DbRetryPolicy>;
  /** Told about errors on idle pooled connections, which must never crash the process. */
  readonly onIdleError?: (err: Error) => void;
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

async function rollbackQuietly(client: pg.PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // The connection is already broken; the server rolls back on its own.
  }
}

/**
 * A statement without parameters is sent as plain text, which is what lets a
 * migration file hold several statements; one with parameters is prepared.
 */
async function run<R extends object>(
  target: pg.Pool | pg.PoolClient,
  text: string,
  params: readonly SqlParam[],
): Promise<QueryResult<R>> {
  const result =
    params.length === 0 ? await target.query<R>(text) : await target.query<R>(text, [...params]);
  return { rows: result.rows, rowCount: result.rowCount ?? 0 };
}

class PoolDb implements Db {
  constructor(
    private readonly pool: pg.Pool,
    private readonly policy: DbRetryPolicy,
    readonly maxConnections: number,
  ) {}

  async query<R extends object = Record<string, unknown>>(
    text: string,
    params: readonly SqlParam[] = [],
  ): Promise<QueryResult<R>> {
    return run<R>(this.pool, text, params);
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    // The pool listens only to its idle connections. One lost while it is ours and no statement
    // runs would otherwise end the process; with this, the next statement on it fails instead.
    const onLost = (): void => {
      broken = true;
    };
    client.on("error", onLost);
    try {
      await client.query("BEGIN");
      const tx: Queryable = {
        query: <R extends object>(text: string, params: readonly SqlParam[] = []) =>
          run<R>(client, text, params),
      };
      const value = await fn(tx);
      await client.query("COMMIT");
      return value;
    } catch (err) {
      broken ||= classifyDbError(err) !== "other";
      if (!broken) await rollbackQuietly(client);
      throw err;
    } finally {
      // A connection that failed is destroyed rather than returned to the pool.
      client.off("error", onLost);
      client.release(broken);
    }
  }

  retry<T>(safety: ReplaySafety, fn: (attempt: number) => Promise<T>): Promise<T> {
    return withDbRetry(safety, fn, this.policy);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * Opens a connection pool. Connecting is lazy: this never throws for an
 * unreachable server; the first statement does. Connects time out quickly so
 * a database outage cannot wedge a claim loop behind a hung socket.
 */
export function connectDb(options: ConnectOptions): Db {
  const maxConnections = options.maxConnections ?? 10;
  const config: pg.PoolConfig = {
    connectionString: options.connectionString,
    max: maxConnections,
    connectionTimeoutMillis: options.connectTimeoutMs ?? 15_000,
    idleTimeoutMillis: options.idleTimeoutMs ?? 10_000,
  };
  if (options.schema !== undefined) {
    if (!SCHEMA_NAME.test(options.schema)) {
      throw new Error("schema must be a lowercase identifier (letters, digits, underscore)");
    }
    config.options = `-c search_path=${options.schema}`;
  }
  const pool = new pg.Pool(config);
  const onIdleError = options.onIdleError;
  pool.on("error", (err) => {
    onIdleError?.(err);
  });
  return new PoolDb(pool, { ...DEFAULT_DB_RETRY, ...options.retry }, maxConnections);
}
