import { randomBytes } from "node:crypto";

import { connectDb } from "../../../src/core/db.js";
import type { Db } from "../../../src/core/db.js";
import { migrate, readMigrations } from "../../../src/core/migrate.js";

/** A migrated, empty schema of its own inside the test database. */
export interface TestDb {
  readonly db: Db;
  readonly schema: string;
  /** Drops the schema and closes every connection. */
  close(): Promise<void>;
}

/** The test database URL. `scripts/test-db.mjs` only runs the integration tests when it is set. */
export function testDatabaseUrl(): string {
  const url = process.env["HAIL_TEST_DATABASE_URL"];
  if (url === undefined || url === "") {
    throw new Error("HAIL_TEST_DATABASE_URL must be set to run the integration tests");
  }
  return url;
}

/**
 * Creates a fresh schema, applies every migration to it and returns a
 * database handle bound to it. Each integration test file gets its own
 * schema, so files never see each other's rows and leave nothing behind.
 */
export async function openTestDb(options: { migrate?: boolean } = {}): Promise<TestDb> {
  const connectionString = testDatabaseUrl();
  const schema = `hail_test_${randomBytes(6).toString("hex")}`;
  const retry = { attempts: 1, delayMs: 0 };
  const admin = connectDb({ connectionString, maxConnections: 1, retry });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = connectDb({ connectionString, schema, maxConnections: 12, retry });
  if (options.migrate !== false) await migrate(db, await readMigrations());
  return {
    db,
    schema,
    close: async () => {
      await db.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.close();
    },
  };
}
