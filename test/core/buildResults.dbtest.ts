import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { PgBuildResultStore } from "../../src/core/buildResultsPg.js";
import type { SqlParam } from "../../src/core/db.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import type { Queryable } from "../../src/core/resourcesPg.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { formatIssueThreadKey } from "../../src/util/threadKey.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const PLAN = "c".repeat(64);
const BUNDLE = new Uint8Array([1, 3, 5, 7]);
const AT = new Date("2031-03-04T12:00:00Z");
let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});

/** Each issue is in a repository of its own, because one repository builds one at a time. */
async function setup(issue: number, state = "building"): Promise<string> {
  const repoId = `repo-${String(issue)}`;
  await testDb.db.query(
    `INSERT INTO build_item (forge, repo_id, repo, issue, state, round, plan_digest, plan_base)
     VALUES ('main', $1, 'octo-org/widgets', $2, $3, 1, $4, $5)`,
    [repoId, issue, state, PLAN, BASE],
  );
  return formatIssueThreadKey("main", repoId, issue);
}

const store = () =>
  new PgBuildResultStore(testDb.db, { fence: unfenced("build result database tests") });

const bundle = (bytes = BUNDLE) => ({
  headSha: HEAD,
  parentSha: BASE,
  remoteSha: BASE,
  bundle: bytes,
});

describe("Postgres build results", () => {
  it("saves idempotently and reads only a bundle with a matching digest", async () => {
    const key = await setup(741);
    const results = store();
    await Promise.all([
      store().save(key, bundle(), { planDigest: PLAN, round: 1 }, AT),
      store().save(key, bundle(), { planDigest: PLAN, round: 1 }, new Date(AT.getTime() + 1000)),
    ]);
    const read = await results.read(key, HEAD);
    assert.deepEqual(read, {
      ...bundle(),
      planDigest: PLAN,
      round: 1,
      createdAt: read?.createdAt,
    });
    assert.ok(
      read?.createdAt.getTime() === AT.getTime() ||
        read?.createdAt.getTime() === AT.getTime() + 1000,
    );
    await testDb.db.query("UPDATE build_result SET bundle = '\\x00'::bytea WHERE commit_sha = $1", [
      HEAD,
    ]);
    assert.equal(await results.read(key, HEAD), null);
    // The same commit saved again repairs it.
    await results.save(key, bundle(), { planDigest: PLAN, round: 1 }, AT);
    assert.deepEqual((await results.read(key, HEAD))?.bundle, BUNDLE);
  });

  it("refuses loudly when the issue is not being built in this round, and a pull request's key", async () => {
    const results = store();
    const save = (key: string, round: number) =>
      results.save(key, bundle(), { planDigest: PLAN, round }, AT);
    const waiting = await setup(744, "waiting");
    await assert.rejects(save(waiting, 1), /not being built/u);
    await assert.rejects(save(await setup(745), 2), /not being built/u);
    await assert.rejects(save("octo-org/widgets#745", 1), /belongs to an issue/u);
    assert.equal(await results.read(waiting, HEAD), null);
  });

  it("replaces older results but keeps the one that the item names", async () => {
    const key = await setup(742);
    const results = store();
    const oldHead = "d".repeat(40);
    await results.save(key, { ...bundle(), headSha: oldHead }, { planDigest: PLAN, round: 1 }, AT);
    await testDb.db.query(
      "UPDATE build_item SET result = $1::jsonb, result_at = $2 WHERE issue = 742",
      [JSON.stringify({ commit: oldHead, planDigest: PLAN, base: BASE }), AT],
    );
    await testDb.db.query("UPDATE build_item SET round = 2 WHERE issue = 742");
    await results.save(key, bundle(), { planDigest: PLAN, round: 2 }, AT);
    const rows = await testDb.db.query<{ commit_sha: string }>(
      "SELECT commit_sha FROM build_result WHERE issue = 742 ORDER BY commit_sha",
    );
    assert.deepEqual(
      rows.rows.map(({ commit_sha }) => commit_sha),
      [HEAD, oldHead],
    );
    await testDb.db.query(
      "UPDATE build_item SET result = jsonb_set(result, '{commit}', to_jsonb($1::text)) WHERE issue = 742",
      [HEAD],
    );
    await results.save(key, bundle(), { planDigest: PLAN, round: 2 }, AT);
    assert.equal(await results.read(key, oldHead), null);
  });

  it("deletes old results only for finished items and honors the preserved-work age limit", async () => {
    const key = await setup(743);
    const results = store();
    await results.save(key, bundle(), { planDigest: PLAN, round: 1 }, AT);
    await testDb.db.query(
      "UPDATE build_result SET created_at = now() - interval '3 days' WHERE issue = 743",
    );
    const days = { ...DEFAULT_RETENTION_DAYS, preservedWork: 1 };
    const retentionDb: Queryable = {
      query: (text, values) => testDb.db.query(text, values as readonly SqlParam[] | undefined),
    };
    const clean = () => runRetention(retentionDb, retentionRules(days), { now: () => new Date() });
    await testDb.db.query(
      "UPDATE build_item SET updated_at = now() - interval '3 days' WHERE issue = 743",
    );
    await clean();
    assert.notEqual(await results.read(key, HEAD), null, "it is still being built");
    await testDb.db.query(
      "UPDATE build_item SET state = 'done', updated_at = now() - interval '3 days' WHERE issue = 743",
    );
    await clean();
    assert.equal(await results.read(key, HEAD), null);
  });
});
