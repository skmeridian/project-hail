// What a claim reads when many jobs were put back for later. Counted in rows,
// not in time, so a slow machine does not change the answer.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { CLAIM_SQL, claimParams } from "../../src/core/claimSql.js";
import type { ClaimAttempt } from "../../src/core/claimSql.js";
import { JOB_KINDS } from "../../src/core/types.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const PUT_BACK = 5000;
const DUE = 20;

interface PlanNode {
  readonly "Actual Rows"?: number;
  readonly "Actual Loops"?: number;
  readonly "Rows Removed by Filter"?: number;
  readonly "Rows Removed by Index Recheck"?: number;
  readonly Plans?: readonly PlanNode[];
}

/** The rows a plan handled in its busiest step, those it threw away included. */
function mostRows(node: PlanNode): number {
  const each =
    (node["Actual Rows"] ?? 0) +
    (node["Rows Removed by Filter"] ?? 0) +
    (node["Rows Removed by Index Recheck"] ?? 0);
  return Math.max(each * (node["Actual Loops"] ?? 1), ...(node.Plans ?? []).map(mostRows));
}

describe("a claim while many jobs wait for a later time", () => {
  let testDb: TestDb;
  before(async () => {
    testDb = await openTestDb();
  });
  after(async () => {
    await testDb.close();
  });

  const queue = (first: number, count: number, due: string): Promise<unknown> =>
    testDb.db.query(
      `INSERT INTO job (kind, thread_key, dedupe_key, payload, available_at)
       SELECT 'run.fixer', 'octo-org/widgets#' || n, 'octo-org/widgets#' || n || ':run.fixer',
              '{}', now() + $3::interval
       FROM generate_series($1::int, $1::int + $2::int - 1) AS n`,
      [first, count, due],
    );
  /** Claims one job and returns what the statement read. */
  const claim = async (token: string): Promise<number> => {
    const attempt: ClaimAttempt = {
      ...{ workerId: "host-a:1", kinds: JOB_KINDS, priorityThreads: [], token },
      excludeRepos: [],
    };
    const { rows } = await testDb.db.query<{ "QUERY PLAN": readonly { Plan: PlanNode }[] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${CLAIM_SQL}`,
      claimParams(attempt),
    );
    const plan = rows[0]?.["QUERY PLAN"][0]?.Plan;
    assert.ok(plan !== undefined, "Postgres explains the statement");
    return mostRows(plan);
  };
  const claimed = async (): Promise<string[]> => {
    const { rows } = await testDb.db.query<{ thread_key: string }>(
      "SELECT thread_key FROM job WHERE state = 'claimed' ORDER BY id",
    );
    return rows.map(({ thread_key }) => thread_key);
  };

  it("reads the due jobs and not the ones that wait", async () => {
    await queue(1, PUT_BACK, "1 hour");
    await testDb.db.query("ANALYZE job");
    const idle = await claim("none-due");
    assert.deepEqual(await claimed(), [], "nothing is due");
    assert.ok(idle < 100, `an idle worker read ${String(idle)} rows`);

    await queue(PUT_BACK + 1, DUE, "0");
    const read = await claim("some-due");
    assert.deepEqual(await claimed(), [`octo-org/widgets#${String(PUT_BACK + 1)}`]);
    assert.ok(read < 10 * DUE, `the claim read ${String(read)} rows`);
  });
});
