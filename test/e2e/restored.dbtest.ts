// An older backup is put back while the code host already shows what Hail did
// since. Nothing may then be posted, pushed, opened or merged a second time.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { item, open, run, writesOf } from "./support/issueWorld.js";
import type { World } from "./support/issueWorld.js";

const names = async ({ db: { db, schema } }: World): Promise<string[]> => {
  const { rows } = await db.query<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables WHERE schemaname = $1
        AND tablename NOT LIKE 'kept\\_%' AND tablename <> 'schema_migration'`,
    [schema],
  );
  return rows.map(({ name }) => name);
};

/** What the nightly backup does, inside the database. */
async function backUp(world: World): Promise<void> {
  for (const name of await names(world)) {
    await world.db.db.query(`DROP TABLE IF EXISTS kept_${name}`);
    await world.db.db.query(`CREATE TABLE kept_${name} AS TABLE ${name}`);
  }
}

/** Puts the backup back, on what looks like another server. */
async function restore(world: World): Promise<void> {
  const tables = await names(world);
  await world.db.db.transaction(async (tx) => {
    await tx.query("SET LOCAL session_replication_role = replica");
    await tx.query(`TRUNCATE ${tables.join(", ")}`);
    for (const name of tables) {
      const { rows } = await tx.query<{ columns: string }>(
        `SELECT string_agg(quote_ident(column_name), ', ') AS columns FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2 AND is_generated = 'NEVER'`,
        [world.db.schema, name],
      );
      const columns = rows[0]?.columns ?? "";
      await tx.query(
        `INSERT INTO ${name} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM kept_${name}`,
      );
    }
    await tx.query("UPDATE installation SET server = '7000000000000000001:16384:1'");
  });
}

const WAITS_FOR_A_PERSON = /already has an open pull request|without a record of it/u;

/** Thrown to end a story whose issue waits for a person: its regular looks go on for good. */
const AT_REST = new Error("at rest");

describe("an older backup that was put back", { timeout: 900_000 }, () => {
  // Everything that Hail writes from a label to a merge, by number: see issueKilled.dbtest.ts.
  // The branch of the build, the first review, and the merge.
  for (const after of [1, 6, 9]) {
    it(`repeats nothing when it knows nothing of write ${String(after)}`, async () => {
      const world = await open();
      const { host } = world;
      let written = 0;
      let restored = false;
      let looks = 0;
      host.onWritten = () => {
        written += 1;
      };
      try {
        await run(world, async () => {
          if (!restored) await backUp(world);
          const once = await world.hail("worker", "--mode", "once", "--capabilities", "agent");
          assert.equal(once.code, 0, once.text);
          if (!restored && written >= after) {
            await restore(world);
            restored = true;
          }
          const [row] = (await item(world)) as { state: string }[];
          if (row?.state === "stopped" && (looks += 1) > 5) throw AT_REST;
        }).catch((error: unknown) => {
          if (error !== AT_REST) throw error;
        });
        assert.ok(restored);
        const writes = writesOf(world);
        const count = (end: string) => writes.filter((write) => write.endsWith(end)).length;
        assert.equal(count("/pulls"), 1);
        assert.ok(count("POST /octo-org/widgets.git/git-receive-pack") <= 2, writes.join("\n"));
        assert.ok(count("/merge") <= 1);
        const said = [host.issue, host.pull].flatMap((at) =>
          (at?.comments ?? []).map(({ body }) => body),
        );
        // Each comment stands once, whoever wrote it before or after the restore.
        assert.equal(new Set(said).size, said.length, said.join("\n---\n"));
        const [end] = (await item(world)) as { state: string }[];
        // Hail goes on, or a person was told why not.
        if (end?.state !== "done") assert.match(said.join("\n"), WAITS_FOR_A_PERSON);
      } finally {
        await world.close();
      }
    });
  }
});
