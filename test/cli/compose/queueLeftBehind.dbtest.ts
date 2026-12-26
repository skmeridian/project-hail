import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { endingLeases, readEnding } from "../../../src/cli/compose/endingRepos.js";
import { leftBehindWatch, warnLeftBehind } from "../../../src/cli/compose/queueLeftBehind.js";
import { parseConfig } from "../../../src/config/parse.js";
import { createRepoOwnershipStore } from "../../../src/core/ownershipPg.js";
import type { ForgeRegistry } from "../../../src/forge/types.js";
import { minimal } from "../../config/fixtures.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { MemoryLogger } from "../../fakes/logger.js";

const forges = {
  ids: () => ["main"],
  get: () => ({
    instance: "https://forge.example",
    repo: {
      stableId: ({ slug }: { slug: string }) =>
        slug === "octo-org/ended" ? Promise.resolve("91") : Promise.reject(new Error("none")),
    },
  }),
} as unknown as ForgeRegistry;

describe("entries left behind in a merge queue, against Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });

  it("reads the entries Hail still follows, and who serves the repository", async () => {
    const { db } = scratch;
    const requested = { mode: "queue", state: "requested" };
    for (const [pr, state, detail] of [
      [1, "confirmed", requested],
      [2, "confirmed", { ...requested, state: "merged" }],
      [3, "confirmed", { ...requested, mode: "direct" }],
      [4, "confirmed", { ...requested, shadow: true }],
      [5, "attempted", null],
    ] as const) {
      await db.query(
        "INSERT INTO effect (thread_key, kind, key, state, detail) VALUES ($1, 'merge', 'c1', $2, $3::jsonb)",
        [`octo-org/gone#${String(pr)}`, state, detail === null ? null : JSON.stringify(detail)],
      );
    }
    await db.query(
      "INSERT INTO thread (thread_key, repo, pr, repo_id) VALUES ('octo-org/gone#1', 'octo-org/gone', 1, '77')",
    );
    const warned = async (instance: string): Promise<unknown[]> => {
      const log = new MemoryLogger();
      await warnLeftBehind(db, parseConfig(minimal()), instance, log);
      return log.events.map(({ name, fields }) => [name, fields?.["repo"], fields?.["prs"]]);
    };
    const warning = [["merge.queue_left_behind.warn", "octo-org/gone", "1"]];
    const elsewhere = [["merge.queue_left_elsewhere", "octo-org/gone", "1"]];
    assert.deepEqual(await warned("one"), warning);
    await db.query(
      `INSERT INTO repo_ownership (repo_id, instance_id, claimed_at, expires_at)
       VALUES ('https://forge.example#id:77', 'two', now(), now() + interval '1 hour')`,
    );
    assert.deepEqual(await warned("one"), elsewhere, "instance two serves it");
    assert.deepEqual(await warned("two"), warning, "its own old lease proves nothing");
  });

  it("makes the looks due at once that follow the entries of a repository that goes", async () => {
    const { db } = scratch;
    const later = async (pr: number, waitsFor: string | null) => {
      const thread = `octo-org/widgets#${String(pr)}`;
      await db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key, payload, available_at)
         VALUES ('run.merge', $1, $1, $2::jsonb, now() + interval '1 hour')`,
        [thread, JSON.stringify(waitsFor === null ? {} : { waitsFor })],
      );
    };
    await later(1, "merge-queue");
    await later(2, "merge-queue");
    await later(3, null);
    await db.query(
      `INSERT INTO effect (thread_key, kind, key, state, detail)
       SELECT 'octo-org/widgets#' || pr, 'merge', 'c1', 'confirmed',
              '{"mode": "queue", "state": "requested"}'::jsonb
       FROM unnest(ARRAY[1, 3]) AS pr`,
    );
    const log = new MemoryLogger();
    const watch = leftBehindWatch(db, "one", log);
    await watch(parseConfig(minimal()));
    const due = async () => {
      const sql = "SELECT thread_key FROM job WHERE available_at <= now() ORDER BY 1";
      return (await db.query<{ thread_key: string }>(sql)).rows.map((row) => row.thread_key);
    };
    assert.deepEqual(await due(), []);
    await watch(parseConfig(minimal({ repos: { "octo-org/widgets": { mode: "off" } } })));
    assert.deepEqual(await due(), ["octo-org/widgets#1"], "only looks at entries on record");
    const leaving = log.events.filter(({ name }) => name === "merge.queue_leaving");
    assert.deepEqual(
      leaving.map(({ fields }) => fields),
      [{ repo: "octo-org/widgets", prs: "1, 3" }],
    );
  });

  it("gives the lease of an ended repository back when no entry is left, and not before", async () => {
    const { db } = scratch;
    const config = parseConfig(minimal({ repos: { "octo-org/ended": { mode: "off" } } }));
    const key = "https://forge.example#id:91";
    await db.query(
      `INSERT INTO effect (thread_key, kind, key, state, detail)
       VALUES ('octo-org/ended#1', 'merge', 'c1', 'confirmed',
               '{"mode": "queue", "state": "requested"}'::jsonb)`,
    );
    await db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, payload)
       VALUES ('run.merge', 'ended', 'octo-org/ended#1', '{}'::jsonb)`,
    );
    await db.query(
      `INSERT INTO repo_ownership (repo_id, instance_id, claimed_at, expires_at)
       VALUES ($1, 'one', now() - interval '2 hours', now() - interval '1 hour')`,
      [key],
    );
    const ending = await readEnding(db, config);
    const leases = endingLeases(ending, {
      ...{ config, db, forges, ownership: createRepoOwnershipStore(db, "process-1") },
      lease: { instanceId: "one", ttlMs: 60_000 },
      ...{ agree: () => Promise.resolve(true), now: () => new Date(), log: new MemoryLogger() },
    });
    const live = async (): Promise<unknown> => {
      const sql = "SELECT expires_at > now() AS live FROM repo_ownership WHERE repo_id = $1";
      return (await db.query<{ live: boolean }>(sql, [key])).rows[0]?.live;
    };
    const slugs = () => leases.taken().map(({ slug }) => slug);

    await leases.take();
    await leases.renew();
    assert.deepEqual([slugs(), await live()], [["octo-org/ended"], true]);

    await db.query("DELETE FROM effect WHERE thread_key = 'octo-org/ended#1'");
    await leases.renew();
    assert.deepEqual([slugs(), await live()], [[], false]);
    assert.equal(leases.leaseKeyOf({ forgeId: "main", slug: "octo-org/ended" }), null);
  });

  it("takes over after the start what the last worker to serve the repository left, but not in a restart", async () => {
    const { db } = scratch;
    const config = parseConfig(minimal());
    const [key, ttlMs] = ["https://forge.example#id:91", 60_000];
    await db.query("TRUNCATE repo_ownership");
    const other = createRepoOwnershipStore(db, "process-2");
    await other.claim(key, "one", ttlMs);
    const leases = endingLeases(await readEnding(db, config), {
      ...{ config, db, forges, ownership: createRepoOwnershipStore(db, "process-1") },
      lease: { instanceId: "one", ttlMs },
      ...{ agree: () => Promise.resolve(true), now: () => new Date(), log: new MemoryLogger() },
    });
    // Queued by the other worker while this one was running.
    await db.query(
      `INSERT INTO effect (thread_key, kind, key, state, detail)
       VALUES ('octo-org/ended#2', 'merge', 'c1', 'confirmed',
               '{"mode": "queue", "state": "requested"}'::jsonb)`,
    );
    await db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, payload)
       VALUES ('run.merge', 'ended-2', 'octo-org/ended#2', '{}'::jsonb)`,
    );
    const slugs = () => leases.taken().map(({ slug }) => slug);
    await leases.take();
    await leases.renew();
    assert.deepEqual(slugs(), [], "the other worker serves it");
    await other.release(key, "one");
    await leases.renew();
    assert.deepEqual(slugs(), [], "it may only be restarting");
    await db.query(
      `UPDATE repo_ownership SET claimed_at = claimed_at - interval '2 minutes',
                                 expires_at = expires_at - interval '2 minutes'`,
    );
    await leases.renew();
    assert.deepEqual(slugs(), ["octo-org/ended"]);
  });
});
