/**
 * The resource ledger on Postgres. Every state change is one statement with
 * its precondition in the `WHERE` clause, so concurrent owners and janitors
 * on any number of hosts cannot both win, and a repeated call is harmless.
 *
 * The store takes a query function by injection and never creates a
 * connection or pool of its own.
 */
import type {
  HostRecord,
  NewResource,
  OwnerKind,
  OwnerRef,
  ResourceFilter,
  ResourceIntent,
  ResourceKind,
  ResourceRecord,
  ResourceState,
  ResourceStore,
} from "./resources.js";
import {
  DEFAULT_TTL_MS,
  RESOURCE_KINDS,
  ResourceConflictError,
  ResourceUnavailableError,
  validateHolder,
  validateNewResource,
} from "./resources.js";

/**
 * The one database capability the cleanup code needs. A `pg.Pool`, a
 * `pg.Client` and a transaction wrapper all satisfy it.
 */
export interface Queryable {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: unknown[]; rowCount?: number | null | undefined }>;
}

const COLUMNS = `id, kind, locator, generation, marker, host, owner_kind, owner_id, owner_lease,
  holder_kind, holder_id, holder_lease, depends_on, state, version, size_bytes,
  created_at, expires_at, last_used_at, updated_at, released_at, attempts, error, meta`;

const UNIQUE_VIOLATION = "23505";
const OWNER_KINDS: readonly OwnerKind[] = ["job", "run", "thread", "host"];
const STATES: readonly ResourceState[] = ["active", "releasing", "released"];

function field(row: unknown, name: string): unknown {
  if (typeof row !== "object" || row === null) throw new TypeError("resource row is not an object");
  return (row as Record<string, unknown>)[name];
}

function text(row: unknown, name: string): string {
  const value = field(row, name);
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  throw new TypeError(`resource column ${name} is not text`);
}

function optionalText(row: unknown, name: string): string | null {
  return field(row, name) === null || field(row, name) === undefined ? null : text(row, name);
}

function date(row: unknown, name: string): Date {
  const value = field(row, name);
  if (value instanceof Date) return value;
  throw new TypeError(`resource column ${name} is not a timestamp`);
}

function oneOf<T extends string>(row: unknown, name: string, allowed: readonly T[]): T {
  const value = text(row, name);
  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) throw new TypeError(`resource column ${name} has unknown value`);
  return match;
}

function owner(row: unknown, prefix: "owner" | "holder"): OwnerRef | null {
  const id = optionalText(row, `${prefix}_id`);
  if (id === null) return null;
  const kind = oneOf(row, `${prefix}_kind`, OWNER_KINDS);
  const lease = optionalText(row, `${prefix}_lease`);
  return lease === null ? { kind, id } : { kind, id, lease };
}

/** Maps a `resource` row to a record, rejecting anything of an unexpected shape. */
export function toResourceRecord(row: unknown): ResourceRecord {
  const rowOwner = owner(row, "owner");
  if (rowOwner === null) throw new TypeError("resource row has no owner");
  const size = optionalText(row, "size_bytes");
  const meta = field(row, "meta");
  const released = field(row, "released_at");
  const generation = optionalText(row, "generation");
  const marker = optionalText(row, "marker");
  return {
    id: text(row, "id"),
    kind: oneOf<ResourceKind>(row, "kind", RESOURCE_KINDS),
    locator: text(row, "locator"),
    host: text(row, "host"),
    owner: rowOwner,
    holder: owner(row, "holder"),
    dependsOn: optionalText(row, "depends_on"),
    state: oneOf(row, "state", STATES),
    version: Number(text(row, "version")),
    sizeBytes: size === null ? null : Number(size),
    createdAt: date(row, "created_at"),
    expiresAt: date(row, "expires_at"),
    lastUsedAt: date(row, "last_used_at"),
    updatedAt: date(row, "updated_at"),
    releasedAt: released instanceof Date ? released : null,
    attempts: Number(text(row, "attempts")),
    error: optionalText(row, "error"),
    meta:
      typeof meta === "object" && meta !== null && !Array.isArray(meta)
        ? (meta as Record<string, unknown>)
        : {},
    ...(generation === null ? {} : { generation }),
    ...(marker === null ? {} : { marker }),
  };
}

/** Row ids are `bigint`; anything else can never match and must not reach a cast. */
function isId(id: string): boolean {
  return /^[0-9]{1,18}$/u.test(id);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof error.code === "string" ? error.code : undefined;
  }
  return undefined;
}

/** {@link ResourceStore} on Postgres. See the contract for the semantics. */
export class PgResourceStore implements ResourceStore {
  /**
   * @param db where statements run; injected, never created here.
   * @param now the clock that stamps rows; one clock per process keeps
   *   expiry and staleness comparisons consistent with what callers computed.
   */
  constructor(
    private readonly db: Queryable,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async change(sql: string, values: unknown[]): Promise<boolean> {
    const result = await this.db.query(sql, values);
    return (result.rowCount ?? result.rows.length) > 0;
  }

  register(resource: NewResource): Promise<ResourceRecord> {
    return this.insert(resource, resource.locator, undefined);
  }

  registerIntent(intent: ResourceIntent): Promise<ResourceRecord> {
    return this.insert(intent, undefined, intent.marker);
  }

  private async insert(
    resource: Omit<NewResource, "locator">,
    locator: string | undefined,
    marker: string | undefined,
  ): Promise<ResourceRecord> {
    validateNewResource({
      ...resource,
      ...(locator === undefined ? {} : { locator }),
      ...(marker === undefined ? {} : { marker }),
    });
    if (resource.dependsOn !== undefined && !isId(resource.dependsOn)) {
      throw new ResourceUnavailableError(`resource ${resource.dependsOn} does not exist`);
    }
    const now = this.now();
    const expiresAt = resource.expiresAt ?? new Date(now.getTime() + DEFAULT_TTL_MS[resource.kind]);
    // Registering a dependent CHANGES the needed row (version, last use) in
    // the same statement. That is what makes a concurrent, already planned
    // removal of the needed row lose: its version check no longer matches.
    const sql = `
      WITH needed AS (
        UPDATE resource
        SET version = version + 1, last_used_at = $1::timestamptz, updated_at = $1::timestamptz
        WHERE id = $2::bigint AND state = 'active'
        RETURNING id
      )
      INSERT INTO resource (kind, locator, host, owner_kind, owner_id, owner_lease,
                            depends_on, created_at, expires_at, last_used_at, updated_at, meta,
                            generation, marker)
      SELECT $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, (SELECT id FROM needed),
             $1::timestamptz, $9::timestamptz, $1::timestamptz, $1::timestamptz, $10::jsonb,
             $11::text, $12::text
      WHERE $2::bigint IS NULL OR EXISTS (SELECT 1 FROM needed)
      RETURNING ${COLUMNS}`;
    let result;
    try {
      result = await this.db.query(sql, [
        now,
        resource.dependsOn ?? null,
        resource.kind,
        locator ?? "",
        resource.host,
        resource.owner.kind,
        resource.owner.id,
        resource.owner.lease ?? null,
        expiresAt,
        JSON.stringify(resource.meta ?? {}),
        resource.generation ?? null,
        marker ?? null,
      ]);
    } catch (error) {
      if (errorCode(error) === UNIQUE_VIOLATION) {
        throw new ResourceConflictError(
          `a live ${resource.kind} resource already uses this locator on ${resource.host}`,
        );
      }
      throw error;
    }
    const row = result.rows[0];
    if (row === undefined) {
      throw new ResourceUnavailableError(
        `resource ${resource.dependsOn ?? "?"} is not active, so nothing new may depend on it`,
      );
    }
    return toResourceRecord(row);
  }

  async attach(id: string, locator: string, generation: string): Promise<void> {
    if (locator.trim() === "") throw new TypeError("resource locator must not be empty");
    if (!isId(id)) return;
    try {
      await this.db.query(
        `UPDATE resource SET locator = $2, generation = $3, updated_at = $4, version = version + 1
         WHERE id = $1::bigint AND state = 'active'
           AND (locator, generation) IS DISTINCT FROM ($2::text, $3::text)`,
        [id, locator, generation, this.now()],
      );
    } catch (error) {
      if (errorCode(error) === UNIQUE_VIOLATION) {
        throw new ResourceConflictError("a live resource already uses this locator");
      }
      throw error;
    }
  }

  async release(id: string): Promise<void> {
    if (!isId(id)) return;
    await this.db.query(
      `UPDATE resource
       SET state = 'released', released_at = $2, updated_at = $2, version = version + 1
       WHERE id = $1::bigint AND state <> 'released'`,
      [id, this.now()],
    );
  }

  async extend(id: string, expiresAt: Date): Promise<boolean> {
    if (!isId(id)) return false;
    return this.change(
      `UPDATE resource SET expires_at = $2, last_used_at = $3, updated_at = $3, version = version + 1
       WHERE id = $1::bigint AND state = 'active'`,
      [id, expiresAt, this.now()],
    );
  }

  async isNeeded(id: string): Promise<boolean> {
    if (!isId(id)) return false;
    const result = await this.db.query(
      "SELECT 1 FROM resource WHERE depends_on = $1::bigint AND state <> 'released' LIMIT 1",
      [id],
    );
    return result.rows.length > 0;
  }

  async get(id: string): Promise<ResourceRecord | null> {
    if (!isId(id)) return null;
    const result = await this.db.query(`SELECT ${COLUMNS} FROM resource WHERE id = $1::bigint`, [
      id,
    ]);
    const row = result.rows[0];
    return row === undefined ? null : toResourceRecord(row);
  }

  async list(filter: ResourceFilter = {}): Promise<ResourceRecord[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    const param = (value: unknown): string => `$${String(values.push(value))}`;
    where.push(`state = ANY(${param(filter.states ?? ["active", "releasing"])}::text[])`);
    if (filter.host !== undefined) where.push(`host = ${param(filter.host)}`);
    if (filter.kinds !== undefined) where.push(`kind = ANY(${param(filter.kinds)}::text[])`);
    if (filter.owner !== undefined) {
      where.push(
        `owner_kind = ${param(filter.owner.kind)}`,
        `owner_id = ${param(filter.owner.id)}`,
      );
      if (filter.owner.lease !== undefined)
        where.push(`owner_lease = ${param(filter.owner.lease)}`);
    }
    const result = await this.db.query(
      `SELECT ${COLUMNS} FROM resource WHERE ${where.join(" AND ")} ORDER BY created_at, id`,
      values,
    );
    return result.rows.map(toResourceRecord);
  }

  async setLocator(id: string, locator: string): Promise<boolean> {
    if (!isId(id)) return false;
    if (locator.trim() === "") throw new TypeError("resource locator must not be empty");
    try {
      return await this.change(
        `UPDATE resource SET locator = $2, updated_at = $3, version = version + 1
         WHERE id = $1::bigint AND state = 'active'`,
        [id, locator, this.now()],
      );
    } catch (error) {
      if (errorCode(error) === UNIQUE_VIOLATION) {
        throw new ResourceConflictError("a live resource already uses this locator");
      }
      throw error;
    }
  }

  async touch(id: string, change: { expiresAt?: Date; sizeBytes?: number } = {}): Promise<boolean> {
    if (!isId(id)) return false;
    return this.change(
      `UPDATE resource
       SET last_used_at = $2, updated_at = $2, version = version + 1,
           expires_at = COALESCE($3, expires_at), size_bytes = COALESCE($4, size_bytes)
       WHERE id = $1::bigint AND state = 'active'`,
      [id, this.now(), change.expiresAt ?? null, change.sizeBytes ?? null],
    );
  }

  async hold(id: string, holder: OwnerRef): Promise<boolean> {
    validateHolder(holder);
    if (!isId(id)) return false;
    return this.change(
      `UPDATE resource
       SET holder_kind = $3, holder_id = $4, holder_lease = $5,
           last_used_at = $2, updated_at = $2, version = version + 1
       WHERE id = $1::bigint AND state = 'active'`,
      [id, this.now(), holder.kind, holder.id, holder.lease ?? null],
    );
  }

  async unhold(id: string, holder: OwnerRef): Promise<boolean> {
    if (!isId(id)) return false;
    return this.change(
      `UPDATE resource
       SET holder_kind = NULL, holder_id = NULL, holder_lease = NULL,
           last_used_at = $2, updated_at = $2, version = version + 1
       WHERE id = $1::bigint AND holder_kind = $3 AND holder_id = $4
         AND holder_lease IS NOT DISTINCT FROM $5`,
      [id, this.now(), holder.kind, holder.id, holder.lease ?? null],
    );
  }

  async beginRelease(
    id: string,
    options: { staleAfterMs: number; ifVersion?: number },
  ): Promise<ResourceRecord | null> {
    if (!isId(id)) return null;
    const now = this.now();
    const staleBefore = new Date(now.getTime() - options.staleAfterMs);
    const result = await this.db.query(
      `UPDATE resource SET state = 'releasing', updated_at = $2, version = version + 1
       WHERE id = $1::bigint
         AND ($4::integer IS NULL OR version = $4::integer)
         AND (state = 'active' OR (state = 'releasing' AND updated_at <= $3))
       RETURNING ${COLUMNS}`,
      [id, now, staleBefore, options.ifVersion ?? null],
    );
    const row = result.rows[0];
    return row === undefined ? null : toResourceRecord(row);
  }

  async completeRelease(
    id: string,
    result: { sizeBytes?: number; note?: string } = {},
  ): Promise<boolean> {
    if (!isId(id)) return false;
    return this.change(
      `UPDATE resource
       SET state = 'released', released_at = $2, updated_at = $2, version = version + 1,
           size_bytes = COALESCE($3, size_bytes), error = $4
       WHERE id = $1::bigint AND state = 'releasing'`,
      [id, this.now(), result.sizeBytes ?? null, result.note ?? null],
    );
  }

  async failRelease(id: string, error: string): Promise<boolean> {
    if (!isId(id)) return false;
    return this.change(
      `UPDATE resource
       SET attempts = attempts + 1, error = $3, updated_at = $2, version = version + 1
       WHERE id = $1::bigint AND state = 'releasing'`,
      [id, this.now(), error.slice(0, 2000)],
    );
  }

  async forget(id: string, note: string): Promise<boolean> {
    if (!isId(id)) return false;
    return this.change(
      `UPDATE resource
       SET state = 'released', released_at = $2, updated_at = $2, version = version + 1, error = $3
       WHERE id = $1::bigint AND state <> 'released'`,
      [id, this.now(), note],
    );
  }

  /** On the database's clock: other hosts compare it, and this host's clock may be wrong. */
  async heartbeatHost(host: string): Promise<void> {
    await this.db.query(
      `INSERT INTO resource_host (host, last_seen_at) VALUES ($1, clock_timestamp())
       ON CONFLICT (host) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
      [host],
    );
  }

  async listHosts(): Promise<HostRecord[]> {
    const result = await this.db.query(
      "SELECT host, last_seen_at, disk_blocked FROM resource_host ORDER BY host",
    );
    return result.rows.map((row) => ({
      host: text(row, "host"),
      lastSeenAt: date(row, "last_seen_at"),
      diskBlocked: optionalText(row, "disk_blocked"),
    }));
  }

  async hostClock(): Promise<Date> {
    const { rows } = await this.db.query("SELECT clock_timestamp() AS now");
    const [row] = rows;
    if (row === undefined) throw new TypeError("the database's clock could not be read");
    return date(row, "now");
  }

  async setDiskBlocked(host: string, reason: string | null): Promise<boolean> {
    const now = this.now();
    // Make sure the row exists, then flip the flag in one conditional update:
    // of any number of concurrent callers, exactly one sees a change.
    await this.db.query(
      `INSERT INTO resource_host (host, last_seen_at) VALUES ($1, clock_timestamp()) ON CONFLICT (host) DO NOTHING`,
      [host],
    );
    return this.change(
      `UPDATE resource_host SET disk_blocked = $2, disk_changed_at = $3
       WHERE host = $1 AND disk_blocked IS DISTINCT FROM $2`,
      [host, reason, now],
    );
  }
}
