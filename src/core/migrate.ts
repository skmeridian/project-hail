import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Db, Queryable } from "./db.js";

/** One migration: its file name (the identity recorded once applied) and its SQL. */
export interface Migration {
  readonly name: string;
  readonly sql: string;
}

/** What {@link migrate} did. */
export interface MigrateResult {
  /** Names applied by this call, in order. */
  readonly applied: readonly string[];
  /** Names that were already recorded and were left alone. */
  readonly skipped: readonly string[];
}

/**
 * How the database's recorded migrations compare with the ones this build
 * ships.
 *
 * - `current`: every shipped file is recorded with the same content and
 *   nothing else is.
 * - `behind`: shipped files are not applied yet (`pending`). Run the migrations.
 * - `ahead`: the database records files this build does not know
 *   (`unknown`): it was migrated by a newer build. This build must not run.
 * - `changed`: a recorded file's content differs from the shipped one
 *   (`changed`). The schema is not what this build expects.
 *
 * When several apply, the order of severity is `changed`, `ahead`, `behind`.
 */
export interface SchemaStatus {
  readonly state: "current" | "behind" | "ahead" | "changed";
  readonly pending: readonly string[];
  readonly unknown: readonly string[];
  readonly changed: readonly string[];
}

/** Why the migration runner refused. Carries file names only, never SQL. */
export class MigrationRefusedError extends Error {
  constructor(
    readonly reason: "ahead" | "changed",
    readonly names: readonly string[],
  ) {
    super(
      reason === "ahead"
        ? `the database has migrations this build does not know: ${names.join(", ")}`
        : `applied migrations differ from the shipped files: ${names.join(", ")}`,
    );
    this.name = "MigrationRefusedError";
  }
}

/**
 * The identity of a migration's content: SHA-256 over its text with every
 * line ending read as `\n` and a leading byte-order mark dropped, so a
 * checkout that converted line endings (Windows) has the same checksum as
 * the one that applied the file.
 */
export function migrationChecksum(sql: string): string {
  const normalised = sql.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  return createHash("sha256").update(normalised, "utf8").digest("hex");
}

const MIGRATION_NAME = /^(\d+)_[a-z0-9][a-z0-9_]*\.sql$/;

/**
 * One session-independent lock shared by every migration runner on the
 * database, whatever schema it targets. Two runners never interleave.
 */
const MIGRATION_LOCK_KEY = 4_241_001;

/**
 * Orders migration file names by their numeric prefix (`2_x` before `10_y`,
 * `099_a` before `100_b`), then by name so the order is total and the same on
 * every host. Throws on a name that does not match `<number>_<snake_case>.sql`,
 * because a silently skipped migration is worse than a refused start.
 */
export function orderMigrationNames(names: readonly string[]): string[] {
  const numbered = names.map((name) => {
    const match = MIGRATION_NAME.exec(name);
    if (match === null) {
      throw new Error(
        `invalid migration file name "${name}": expected <number>_<lowercase_words>.sql`,
      );
    }
    return { name, order: Number(match[1]) };
  });
  const seen = new Set<string>();
  for (const { name } of numbered) {
    if (seen.has(name)) throw new Error(`duplicate migration file name "${name}"`);
    seen.add(name);
  }
  return numbered
    .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((entry) => entry.name);
}

/** The `migrations/` directory shipped with this package, resolved from source and from `dist/` alike. */
export function defaultMigrationsDir(): string {
  return fileURLToPath(new URL("../../migrations", import.meta.url));
}

/**
 * Reads every `.sql` file of a directory, in application order. Files with
 * another extension (the README) are ignored; a `.sql` file with a malformed
 * name is an error.
 */
export async function readMigrations(dir: string = defaultMigrationsDir()): Promise<Migration[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".sql"))
    .map((entry) => entry.name);
  const migrations: Migration[] = [];
  for (const name of orderMigrationNames(names)) {
    migrations.push({ name, sql: await readFile(join(dir, name), "utf8") });
  }
  return migrations;
}

interface RecordedRow {
  name: string;
  checksum: string | null;
}

/** Pure comparison of what the database records with what this build ships. */
export function compareSchema(
  recorded: readonly { readonly name: string; readonly checksum: string | null }[],
  migrations: readonly Migration[],
): SchemaStatus {
  const shipped = new Map(migrations.map((m) => [m.name, migrationChecksum(m.sql)]));
  const seen = new Map(recorded.map((row) => [row.name, row.checksum]));
  const ordered = orderMigrationNames([...shipped.keys()]);
  const pending = ordered.filter((name) => !seen.has(name));
  const unknown = [...seen.keys()].filter((name) => !shipped.has(name)).sort();
  // A row without a checksum was applied before checksums were recorded; `migrate` adopts the shipped one.
  const changed = ordered.filter((name) => {
    const checksum = seen.get(name);
    return checksum !== undefined && checksum !== null && checksum !== shipped.get(name);
  });
  const state =
    changed.length > 0
      ? "changed"
      : unknown.length > 0
        ? "ahead"
        : pending.length > 0
          ? "behind"
          : "current";
  return { state, pending, unknown, changed };
}

async function readRecorded(db: Queryable): Promise<RecordedRow[]> {
  const table = await db.query<{ present: boolean; checksum: boolean }>(
    `SELECT to_regclass('schema_migration') IS NOT NULL AS present,
            EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = current_schema()
                       AND table_name = 'schema_migration'
                       AND column_name = 'checksum') AS checksum`,
  );
  const shape = table.rows[0];
  if (shape?.present !== true) return [];
  const rows = await db.query<RecordedRow>(
    shape.checksum
      ? "SELECT name, checksum FROM schema_migration"
      : "SELECT name, NULL::text AS checksum FROM schema_migration",
  );
  return rows.rows;
}

/**
 * Compares the database with the migrations this build ships, reading only.
 * It creates nothing, so it is safe from a process that must not migrate.
 *
 * Invariant: a worker, the webhook server and the tick start only on
 * `current`. A schema that is behind, ahead or changed is not the schema the
 * code was written against, and guessing is how rows get corrupted.
 */
export async function schemaStatus(
  db: Queryable,
  migrations: readonly Migration[],
): Promise<SchemaStatus> {
  return compareSchema(await readRecorded(db), migrations);
}

/**
 * Applies every migration that is not yet recorded, in numeric order.
 *
 * Invariants:
 * - One database-wide lock is held from before the first read until after
 *   the last file, so runners never interleave: of several started together
 *   one does the work and the others then find nothing to do.
 * - Each file runs in its own transaction together with the row that records
 *   it and its checksum, so a file is applied completely or not at all; a
 *   failure stops the run and leaves the earlier files applied.
 * - Nothing is applied when the database records a file this build does not
 *   know (it is ahead of the code) or a recorded file's content differs from
 *   the shipped one (an applied migration was edited). Both are refused
 *   before any change, with the file names.
 * - A row recorded before checksums existed adopts the shipped checksum once.
 *
 * The lock is held on one connection while each file uses another, so a pool
 * that allows only one is refused at once instead of waiting for itself. The caller's `migrations` need
 * not be sorted; order is decided here.
 *
 * @throws {MigrationRefusedError} when the database is ahead or an applied file changed.
 */
export async function migrate(db: Db, migrations: readonly Migration[]): Promise<MigrateResult> {
  if (db.maxConnections !== undefined && db.maxConnections < 2) {
    throw new RangeError("migrate needs a connection pool that allows at least two connections");
  }
  const byName = new Map(migrations.map((migration) => [migration.name, migration]));
  const ordered = orderMigrationNames(migrations.map((migration) => migration.name));

  return db.transaction(async (lock) => {
    await lock.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
    await db.transaction(async (tx) => {
      await tx.query(
        `CREATE TABLE IF NOT EXISTS schema_migration (
           name       text PRIMARY KEY,
           applied_at timestamptz NOT NULL DEFAULT now()
         )`,
      );
      await tx.query("ALTER TABLE schema_migration ADD COLUMN IF NOT EXISTS checksum text");
    });

    const recorded = await readRecorded(db);
    const status = compareSchema(recorded, migrations);
    if (status.changed.length > 0) throw new MigrationRefusedError("changed", status.changed);
    if (status.unknown.length > 0) throw new MigrationRefusedError("ahead", status.unknown);

    const known = new Map(recorded.map((row) => [row.name, row.checksum]));
    const applied: string[] = [];
    const skipped: string[] = [];
    for (const name of ordered) {
      const migration = byName.get(name);
      if (migration === undefined) continue;
      const checksum = migrationChecksum(migration.sql);
      if (known.has(name)) {
        if (known.get(name) === null) {
          await db.query(
            "UPDATE schema_migration SET checksum = $2 WHERE name = $1 AND checksum IS NULL",
            [name, checksum],
          );
        }
        skipped.push(name);
        continue;
      }
      await db.transaction(async (tx) => {
        await tx.query(migration.sql);
        await tx.query("INSERT INTO schema_migration (name, checksum) VALUES ($1, $2)", [
          name,
          checksum,
        ]);
      });
      applied.push(name);
    }
    return { applied, skipped };
  });
}
