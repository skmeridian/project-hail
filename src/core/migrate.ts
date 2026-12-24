import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Db } from "./db.js";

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

/**
 * Applies every migration that is not yet recorded, in numeric order.
 *
 * Each file runs in its own transaction together with the row that records
 * it, so a file is applied completely or not at all. Every transaction first
 * takes one database-wide lock, so any number of processes may call this at
 * the same time (several workers starting at once): one applies a file, the
 * others wait, see it recorded and skip it. Running it again is a no-op.
 *
 * The caller's `migrations` need not be sorted; order is decided here.
 */
export async function migrate(db: Db, migrations: readonly Migration[]): Promise<MigrateResult> {
  const byName = new Map(migrations.map((migration) => [migration.name, migration]));
  const ordered = orderMigrationNames(migrations.map((migration) => migration.name));

  await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
    await tx.query(
      `CREATE TABLE IF NOT EXISTS schema_migration (
         name       text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
  });

  const applied: string[] = [];
  const skipped: string[] = [];
  for (const name of ordered) {
    const migration = byName.get(name);
    if (migration === undefined) continue;
    const ran = await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
      const recorded = await tx.query("SELECT 1 FROM schema_migration WHERE name = $1", [name]);
      if (recorded.rowCount > 0) return false;
      await tx.query(migration.sql);
      await tx.query("INSERT INTO schema_migration (name) VALUES ($1)", [name]);
      return true;
    });
    (ran ? applied : skipped).push(name);
  }
  return { applied, skipped };
}
