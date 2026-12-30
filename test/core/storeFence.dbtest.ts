// Every store of repository state writes behind the ownership fence: after a
// takeover the old holder's writes are refused and change nothing. Each write
// method of each fenced store has one case here; a new one belongs in the list.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { createArtifactStore } from "../../src/core/artifacts.js";
import type { PreservedWorkEntry } from "../../src/core/artifacts.js";
import type { Db, Queryable, SqlParam } from "../../src/core/db.js";
import { PgEffectLedger } from "../../src/core/effects.js";
import { PgHoldStore } from "../../src/core/holds.js";
import {
  OwnershipLostError,
  ownershipWriteFence,
  unfenced,
} from "../../src/core/ownershipFence.js";
import type { WriteFence } from "../../src/core/ownershipFence.js";
import { createRepoOwnershipStore } from "../../src/core/ownershipPg.js";
import { PgJobStore } from "../../src/core/queue.js";
import { PgRetryBudgetStore } from "../../src/core/retryBudgetStore.js";
import { PgScanResultStore } from "../../src/core/scanResultsPg.js";
import { ThreadRenamedError } from "../../src/core/threadNames.js";
import { PgThreadStore } from "../../src/core/threads.js";
import type { Lease, NewJob, OwnershipFence } from "../../src/core/types.js";
import type { Queryable as UsageQueryable, TransactionalDb } from "../../src/core/usageStore.js";
import { createUsageLedger, exclusiveLedger } from "../../src/core/usageStore.js";
import { PgVerdictLog } from "../../src/core/verdictsPg.js";
import { PgWaitStore } from "../../src/core/waits.js";
import { PgShadowCommitStore } from "../../src/core/shadowCommits.js";
import { PgShadowDecisionStore } from "../../src/core/shadowDecisions.js";
import { PgBuildResultStore } from "../../src/core/buildResultsPg.js";
import { createBudgetLedger } from "../../src/pipeline/budgetLedger.js";
import {
  PgCommandConsentStore,
  PgConflictTries,
  PgLimitGrantStore,
  PgMergeLineStore,
  PgOptInStore,
  PgStepLedger,
} from "../../src/pipeline/stores/index.js";
import { stopNotice } from "./support/stopNotice.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const REPO = "https://forge.example#id:101";
const OTHER_REPO = "https://forge.example#id:202";
const KEY = "octo-org/widgets#1";
const RENAMED = "octo-org/sprockets#1";
const OTHER_KEY = "octo-org/gadgets#1";
const HEAD = "a1b2c3d";
const TABLES = [
  "thread",
  "thread_wait",
  "job",
  "effect",
  "hold",
  "retry_budget",
  "preserved_work",
  "opt_in",
  "loop_start",
  "limit_grant",
  "command_consent",
  "verdict",
  "step_budget",
  "shadow_commit",
  "shadow_patch",
  "shadow_decision",
  "conflict_try",
  "scan_result",
  "usage_ledger",
  "build_result",
] as const;
const PAST = new Date(Date.now() - 60_000);
const RESUME = { followUp: { kind: "run.merge", payload: {} } } as const;

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});

after(async () => {
  await testDb.close();
});

/** The handle the budget and artifact stores take, over the same connection pool. */
function rowsOf(db: Db): TransactionalDb {
  const over = (target: Queryable): UsageQueryable => ({
    query: async (text, values) => target.query(text, values as SqlParam[] | undefined),
  });
  return { ...over(db), transaction: (fn) => db.transaction((tx) => fn(over(tx))) };
}

/** The stores over one fence. A write outside a transaction fails: the fence could not cover it. */
function stores(fence: WriteFence) {
  const strict: Db = {
    query: (text, params) =>
      /\b(?:INSERT|UPDATE|DELETE)\b/u.test(text)
        ? Promise.reject(new Error(`a write outside the fenced transaction: ${text}`))
        : testDb.db.query(text, params),
    transaction: (fn) => testDb.db.transaction(fn),
    retry: (safety, fn) => testDb.db.retry(safety, fn),
    close: () => Promise.resolve(),
  };
  const state = { isShadow: () => false, fence };
  return {
    verdicts: new PgVerdictLog(strict, state),
    scans: new PgScanResultStore(strict, state),
    optIns: new PgOptInStore(strict, state),
    limitGrants: new PgLimitGrantStore(strict, state),
    mergeLine: new PgMergeLineStore(strict, { fence }),
    commandConsent: new PgCommandConsentStore(strict, state),
    steps: new PgStepLedger(strict, state),
    conflicts: new PgConflictTries(strict, state),
    threads: new PgThreadStore(strict, { fence }),
    waits: new PgWaitStore(strict, { fence }),
    effects: new PgEffectLedger(strict, { fence }),
    holds: new PgHoldStore(strict, { fence }),
    jobs: new PgJobStore(testDb.db, { fence, onExhausted: stopNotice }),
    budget: new PgRetryBudgetStore(strict, { fence }),
    shadowCommits: new PgShadowCommitStore(strict, { ...state, isShadow: () => true }),
    shadowDecisions: new PgShadowDecisionStore(strict, { ...state, isShadow: () => true }),
    buildResults: new PgBuildResultStore(strict, { fence }),
    artifacts: createArtifactStore(rowsOf(strict), { fence }),
    usage: createBudgetLedger({
      rules: [],
      // Settling, releasing and expiring write outside the fence on purpose.
      ledger: createUsageLedger(rowsOf(testDb.db), "main"),
      exclusive: exclusiveLedger(rowsOf(strict), { fence, defaultForgeId: "main" }),
      now: () => new Date(),
      unpricedCostUsd: null,
    }),
  };
}
type Stores = ReturnType<typeof stores>;

/** One write method: what has to be there first, and the call. */
interface Case {
  readonly seed?: (s: Stores) => Promise<unknown>;
  readonly write: (s: Stores) => Promise<unknown>;
}

const MERGED = { threadKey: KEY, headSha: HEAD, baseSha: "b1" } as const;
const tried = (s: Stores): Promise<unknown> =>
  s.conflicts.started({
    ...MERGED,
    files: [{ path: "a.ts" }],
    conflictTry: { ordinal: 1, extension: null },
  });
const thread = (s: Stores): Promise<unknown> => s.threads.ensure(KEY, "octo-org/widgets", 1);
const parked = (s: Stores): Promise<unknown> =>
  s.waits.wait(KEY, HEAD, "checks-pending", ["checks"], undefined, RESUME);

const ALICE = { id: "1001", login: "alice" };
const EFFECT = [KEY, "comment.post", "k1"] as const;
const reserved = (s: Stores): Promise<unknown> => s.effects.reserve(...EFFECT, HEAD);
const attempted = async (s: Stores): Promise<unknown> => {
  await reserved(s);
  return s.effects.markAttempted(...EFFECT, undefined, true);
};
const PLACE = { base: "main", head: HEAD, paths: null };
const inLine = (s: Stores): Promise<unknown> => s.mergeLine.join(KEY, PLACE);
const held = (s: Stores): Promise<unknown> => s.holds.place(KEY, "h1", "freeze", ALICE);
const MERGE: NewJob = {
  kind: "run.merge",
  threadKey: KEY,
  dedupeKey: `${KEY}:merge`,
  payload: { headSha: HEAD },
};
const queued = (s: Stores): Promise<unknown> => s.jobs.enqueue(MERGE);
let claim: Lease | undefined;
const claimedJob = async (s: Stores): Promise<void> => {
  await queued(s);
  claim = (await s.jobs.claim({ workerId: "w1" }))?.lease;
};
const claimed = (): Lease => {
  assert.ok(claim);
  return claim;
};
const NEXT: NewJob = { ...MERGE, kind: "run.fixer", dedupeKey: `${KEY}:fix` };
const SCOPE = { threadKey: KEY, head: HEAD, step: "run.fixer" };
const spent = (s: Stores): Promise<unknown> => s.budget.spend(SCOPE, "attempt");
const saved = (s: Stores): Promise<PreservedWorkEntry> =>
  s.artifacts.save({
    id: "w1",
    threadKey: KEY,
    headSha: HEAD,
    baseSha: "0a0a0a0",
    runId: "run-1",
    patch: new Uint8Array([1, 2, 3]),
    createdAt: PAST,
  });
const RUN = { runId: "r1", threadKey: KEY, repo: "octo-org/widgets", runner: "hosted" };
const USED = { inputTokens: 120, outputTokens: 30, estimated: false };
const reservedRun = (s: Stores): Promise<unknown> => s.usage.reserve(RUN, USED);
const AT = "2026-01-02T03:04:05.000Z";
const optedIn = (s: Stores): Promise<unknown> => s.optIns.open(KEY, AT);
const granted = (s: Stores): Promise<unknown> =>
  s.limitGrants.grant({ threadKey: KEY, head: HEAD, grantedBy: ALICE, commentId: "1" });

const CASES: Readonly<Record<string, Case>> = {
  "threads.ensure": { write: thread },
  "threads.ensure (with a repository id)": {
    write: (s) => s.threads.ensure(KEY, "octo-org/widgets", 1, "101"),
  },
  "threads.ensure (rename)": {
    seed: (s) => s.threads.ensure("octo-org/old-name#1", "octo-org/old-name", 1, "101"),
    write: (s) => s.threads.ensure(KEY, "octo-org/widgets", 1, "101"),
  },
  "threads.beginCycle": { seed: thread, write: (s) => s.threads.beginCycle(KEY, 0) },
  "threads.handBackCycle": {
    seed: async (s) => {
      await thread(s);
      await s.threads.beginCycle(KEY, 0);
    },
    write: (s) => s.threads.handBackCycle(KEY, 1),
  },
  "threads.setClosed": { seed: thread, write: (s) => s.threads.setClosed(KEY, true) },
  "threads.setPhase": { seed: thread, write: (s) => s.threads.setPhase(KEY, "fixing") },
  "threads.setHead": { seed: thread, write: (s) => s.threads.setHead(KEY, HEAD, null) },
  "waits.wait": { write: parked },
  "waits.resume": { seed: parked, write: (s) => s.waits.resume(KEY, "checks", HEAD) },
  "waits.clear": { seed: parked, write: (s) => s.waits.clear(KEY) },
  "effects.reserve": { write: reserved },
  "effects.markAttempted": { seed: reserved, write: (s) => s.effects.markAttempted(...EFFECT) },
  "effects.markLeaving": {
    seed: async (s) => {
      await claimedJob(s);
      await attempted(s);
    },
    write: (s) => s.effects.markLeaving(...EFFECT, claimed()),
  },
  "effects.takeBackNeverLeft": {
    seed: async (s) => {
      await claimedJob(s);
      await attempted(s);
    },
    write: (s) => s.effects.takeBackNeverLeft(...EFFECT, claimed()),
  },
  "effects.confirm": { seed: reserved, write: (s) => s.effects.confirm(...EFFECT) },
  "effects.record": { write: (s) => s.effects.record(...EFFECT) },
  "effects.release": { seed: reserved, write: (s) => s.effects.release(...EFFECT) },
  "effects.clearHead": {
    seed: reserved,
    write: (s) => s.effects.clearHead(KEY, "comment.post", HEAD),
  },
  "holds.place": { write: held },
  "holds.lift": { seed: held, write: (s) => s.holds.lift(KEY, "h1", ALICE) },
  "jobs.enqueue": { write: queued },
  "jobs.enqueue (merging into a queued job)": {
    seed: queued,
    write: (s) => s.jobs.enqueue({ ...MERGE, payload: { headSha: HEAD, note: "again" } }),
  },
  "jobs.enqueueAt": { write: (s) => s.jobs.enqueueAt(MERGE, new Date()) },
  "jobs.supersede": {
    seed: claimedJob,
    write: (s) => s.jobs.supersede("1", "stopped"),
  },
  "jobs.finish (with a follow-up)": {
    seed: claimedJob,
    write: (s) => s.jobs.finish(claimed(), { kind: "done", summary: "ok" }, [NEXT]),
  },
  "jobs.fail (with a notice)": {
    seed: claimedJob,
    write: (s) => s.jobs.fail(claimed(), { error: "no", retry: false, followUps: [NEXT] }),
  },
  "jobs.supersedeQueued": { seed: queued, write: (s) => s.jobs.supersedeQueued(KEY, "stopped") },
  "budget.spend": { write: spent },
  "budget.reset": { seed: spent, write: (s) => s.budget.reset(KEY, HEAD) },
  "usage.reserve": { write: reservedRun },
  "artifacts.save": { write: saved },
  "verdicts.record": {
    write: (s) =>
      s.verdicts.record({
        threadKey: KEY,
        headSha: HEAD,
        source: "internal",
        verdict: "changes",
        cycle: 1,
        detail: {},
      }),
  },
  "scans.save": {
    write: (s) =>
      s.scans.save(
        KEY,
        { repoId: REPO, pr: 1, kind: "secrets", head: HEAD, base: "b2c3d4e", configHash: "x" },
        { outcome: "clean", findings: [] },
        0,
      ),
  },
  "optIns.open": { write: optedIn },
  "optIns.close": { seed: optedIn, write: (s) => s.optIns.close(KEY) },
  "mergeLine.join": { write: inLine },
  "mergeLine.wait": {
    seed: inLine,
    write: (s) =>
      s.mergeLine.wait(KEY, { threadKey: KEY, number: 1, shared: true, paths: ["a.ts"] }),
  },
  "mergeLine.forgetPaths": { seed: inLine, write: (s) => s.mergeLine.forgetPaths(KEY) },
  "mergeLine.drop": {
    seed: inLine,
    write: async (s) => {
      const { rows } = await testDb.db.query<{ turn: string }>(
        "SELECT detail->>'turn' AS turn FROM effect WHERE kind = 'merge-line'",
      );
      return s.mergeLine.drop(KEY, { threadKey: KEY, turn: rows[0]?.turn ?? "" }, true);
    },
  },
  "mergeLine.leave": { seed: inLine, write: (s) => s.mergeLine.leave(KEY) },
  "limitGrants.grant": { write: granted },
  "limitGrants.use": {
    seed: granted,
    write: (s) => s.limitGrants.use(KEY, "1", { limit: "fix_rounds", amount: 1, historyLength: 0 }),
  },
  "commandConsent.markStale": { write: (s) => s.commandConsent.markStale(KEY) },
  "commandConsent.set": {
    seed: async (s) => assert.equal(await s.commandConsent.markStale(KEY), 1),
    write: (s) => s.commandConsent.set(KEY, null, 1),
  },
  "steps.spend": {
    write: (s) => s.steps.spend({ threadKey: KEY, headSha: HEAD, step: "fix.run" }),
  },
  "shadowDecisions.record": {
    write: (s) =>
      s.shadowDecisions.record(
        {
          ...{ threadKey: KEY, headSha: "a".repeat(40), commitSha: "a".repeat(40) },
          ...{ outcome: "would-merge", because: [], onlyIf: [] },
          ...{ review: null, external: null, resolvedByFix: 0, notice: null },
        },
        new Date(),
      ),
  },
  "shadowCommits.save": {
    write: (s) =>
      s.shadowCommits.save(
        KEY,
        {
          ...{ headSha: "a".repeat(40), parentSha: "b".repeat(40), remoteSha: "b".repeat(40) },
          bundle: new Uint8Array([1]),
        },
        { files: [], patch: null },
        PAST,
      ),
  },
  "buildResults.save": {
    seed: () =>
      testDb.db.query(
        `INSERT INTO build_item (forge, repo_id, repo, issue, state)
         VALUES ('main', '42', 'octo-org/widgets', 1, 'building')`,
      ),
    write: (s) =>
      s.buildResults.save(
        "issue:main@42#1",
        {
          ...{ headSha: "a".repeat(40), parentSha: "b".repeat(40), remoteSha: "b".repeat(40) },
          bundle: new Uint8Array([1]),
        },
        { planDigest: "c".repeat(64), round: 1 },
        PAST,
      ),
  },
  "conflicts.started": { write: tried },
  "conflicts.settled": {
    seed: tried,
    write: (s) => s.conflicts.settled({ ...MERGED, madeHead: "m1" }),
  },
  "conflicts.returned": {
    seed: tried,
    write: (s) => s.conflicts.returned({ ...MERGED, conflictTry: { ordinal: 1, extension: null } }),
  },
  "artifacts.take": { seed: saved, write: (s) => s.artifacts.take("w1", "run-2", new Date()) },
};

const seeding = unfenced("seeds a fence test");

async function reset(): Promise<void> {
  await testDb.db.query(`TRUNCATE ${TABLES.join(", ")}, repo_ownership RESTART IDENTITY CASCADE`);
}

/** Everything the stores hold, as text. */
async function contents(): Promise<string> {
  const rows: unknown[] = [];
  for (const table of TABLES) {
    rows.push((await testDb.db.query(`SELECT * FROM ${table} t ORDER BY t::text`)).rows);
  }
  return JSON.stringify(rows);
}

async function lease(instanceId: string, repo = REPO): Promise<OwnershipFence> {
  const claim = await createRepoOwnershipStore(
    { query: async (text, values) => testDb.db.query(text, values as string[]) },
    "process-1",
  ).claim(repo, instanceId, 600_000);
  assert.ok(claim.held, `${instanceId} takes the lease`);
  return claim.ownership;
}

/** The current holder stalls until its lease runs out, and another instance takes the repository. */
async function takeover(by: string): Promise<OwnershipFence> {
  await testDb.db.query(
    `UPDATE repo_ownership SET expires_at = claimed_at + interval '1 microsecond'`,
  );
  return lease(by);
}

const holding = (held: OwnershipFence): Stores => stores(ownershipWriteFence(() => held));

describe("ownership fence: every store write", () => {
  for (const [name, { seed, write }] of Object.entries(CASES)) {
    it(`${name}: refused after a takeover, and nothing changed`, async () => {
      await reset();
      await seed?.(stores(seeding));
      const old = await lease("hail-a");
      const next = await takeover("hail-b");
      const before = await contents();
      await assert.rejects(write(holding(old)), OwnershipLostError);
      // The same instance under its old epoch is just as stale.
      await assert.rejects(write(holding({ ...next, epoch: next.epoch - 1 })), OwnershipLostError);
      await assert.rejects(write(stores(ownershipWriteFence(() => null))), OwnershipLostError);
      assert.equal(await contents(), before);
      await write(holding(next));
      assert.notEqual(await contents(), before, "the new holder's write goes through");
    });
  }

  for (const [name, { seed, write }] of Object.entries(CASES)) {
    // Found by its id: the write is fenced for the key the work has now.
    if (name === "artifacts.take") continue;
    // The key of an issue holds the id of the repository, so a rename leaves it as it is.
    if (name === "buildResults.save") continue;
    // Kept for the pull request under its new key: "keeps the patch of the run that the rename interrupted".
    if (name === "artifacts.save") continue;
    // These say whose key it is. They pass for the leased repository (it has its old name back).
    if (/^threads\.ensure \(/u.test(name)) continue;
    it(`${name}: refused under a key from before a rename, and nothing changed`, async () => {
      await reset();
      const seeds = stores(seeding);
      await seeds.threads.ensure(KEY, "octo-org/widgets", 1, "101");
      await seed?.(seeds);
      await seeds.threads.ensure(RENAMED, "octo-org/sprockets", 1, "101");
      const before = await contents();
      const answer = await write(holding(await lease("hail-a"))).catch((error: unknown) => error);
      // An ending or a cancellation of the job finds that the job is no longer claimed.
      const gone = name.startsWith("jobs.") && answer === false;
      assert.ok(gone || answer instanceof ThreadRenamedError, String(answer));
      assert.equal(await contents(), before);
    });
  }

  it("a write past the fence commits before a rename can happen", async () => {
    await reset();
    const seeds = stores(seeding);
    await seeds.threads.ensure(KEY, "octo-org/widgets", 1, "101");
    const held = await lease("hail-a");
    let renamed: Promise<unknown> | undefined;
    const { optIns } = stores(async (tx, key) => {
      await ownershipWriteFence(() => held)(tx, key);
      renamed = seeds.threads.ensure(RENAMED, "octo-org/sprockets", 1, "101");
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await optIns.open(KEY, AT);
    await renamed;
    assert.ok(await seeds.optIns.get(RENAMED), "the rename took the row along");
  });

  it("a write past the fence commits before a takeover can happen", async () => {
    await reset();
    await thread(stores(seeding));
    const old = await lease("hail-a");
    let claimed: Promise<OwnershipFence> | undefined;
    const order: string[] = [];
    const { threads } = stores(async (tx, key) => {
      await ownershipWriteFence(() => old)(tx, key);
      // The takeover starts while the write's transaction is open; it has to wait for it.
      claimed = takeover("hail-b").then((next) => {
        order.push("takeover");
        return next;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      order.push("write");
    });
    assert.equal(await threads.beginCycle(KEY, 0), 1);
    assert.ok(claimed);
    await claimed;
    assert.deepEqual(order, ["write", "takeover"]);
    await assert.rejects(holding(old).threads.beginCycle(KEY, 1), OwnershipLostError);
  });
});

describe("ownership fence: queue writes that do not need it", () => {
  const refusing = ownershipWriteFence(() => null);

  it("a delivery is recorded and its job enqueued by an instance that owns nothing", async () => {
    await reset();
    const { jobs } = stores(refusing);
    const result = await jobs.ingest(
      { deliveryId: "d-1", event: "push", action: null, repo: "octo-org/widgets", payload: {} },
      [MERGE],
    );
    assert.equal(result.jobs.length, 1);
    await testDb.db.query(`TRUNCATE delivery`);
  });

  it("does not retain delivery text while keeping the job payload", async () => {
    await reset();
    const { jobs } = stores(refusing);
    const secretText = "invented delivery body text";
    const result = await jobs.ingest(
      {
        deliveryId: "signed-delivery",
        event: "pull_request",
        action: "opened",
        repo: "octo-org/widgets",
        payload: { body: secretText },
      },
      [{ ...MERGE, payload: { needed: secretText } }],
    );
    const enqueued = result.jobs[0];
    assert.ok(enqueued);
    const delivery = await testDb.db.query<{ payload: unknown }>(
      "SELECT payload FROM delivery WHERE delivery_guid = 'signed-delivery'",
    );
    const queued = await testDb.db.query<{ payload: unknown }>(
      "SELECT payload FROM job WHERE id = $1",
      [enqueued.jobId],
    );
    assert.deepEqual(delivery.rows[0]?.payload, {});
    assert.deepEqual(queued.rows[0]?.payload, { needed: secretText });
    await testDb.db.query("TRUNCATE delivery");
  });

  it("a job is claimed, handed back, retried and ended under its own lease", async () => {
    await reset();
    await queued(stores(seeding));
    const { jobs } = stores(refusing);
    const again = async (): Promise<Lease> => {
      const next = await jobs.claim({ workerId: "w1" });
      assert.ok(next);
      return next.lease;
    };
    const requeue = { availableAt: PAST, reason: "ownership-lost" };
    assert.equal(await jobs.requeueWithoutAttempt(await again(), requeue), "requeued");
    assert.equal(await jobs.fail(await again(), { error: "later", retry: true }), true);
    assert.equal(await jobs.finish(await again(), { kind: "done", summary: "merged" }), true);
  });
});

describe("ownership fence: what a run did is recorded whoever owns the repository", () => {
  const usageRow = async () => {
    const found = await testDb.db.query<{ state: string; tokens: number }>(
      `SELECT state, (input_tokens + output_tokens)::int AS tokens FROM usage_ledger`,
    );
    return found.rows;
  };

  it("a run started before the takeover still settles its spend", async () => {
    await reset();
    const old = holding(await lease("hail-a"));
    await reservedRun(old);
    await takeover("hail-b");
    assert.equal(await old.usage.settle("r1", USED), true);
    assert.deepEqual(await usageRow(), [{ state: "settled", tokens: 150 }]);
  });

  it("a run that never started gives its reservation back, for the new owner to use", async () => {
    await reset();
    const old = holding(await lease("hail-a"));
    await reservedRun(old);
    await takeover("hail-b");
    await old.usage.release("r1");
    assert.deepEqual(await usageRow(), []);
  });
});

describe("ownership fence: an outward write", () => {
  it("is not sent by a stale owner", async () => {
    await reset();
    const old = await lease("hail-a");
    await takeover("hail-b");
    let sent = 0;
    const send = (): Promise<void> => {
      sent += 1;
      return Promise.resolve();
    };
    await assert.rejects(holding(old).effects.once(...EFFECT, send), OwnershipLostError);
    assert.equal(sent, 0);
  });

  it("sent just before a takeover stays attempted, and the new owner settles it by probing", async () => {
    await reset();
    const old = await lease("hail-a");
    let next: OwnershipFence | undefined;
    let sent = 0;
    const send = async (): Promise<void> => {
      sent += 1;
      next = await takeover("hail-b");
    };
    await assert.rejects(holding(old).effects.once(...EFFECT, send), OwnershipLostError);
    assert.ok(next);
    const { effects } = holding(next);
    assert.equal((await effects.get(...EFFECT))?.state, "attempted");
    const settled = await effects.once(...EFFECT, send, {
      probe: () => Promise.resolve({ happened: true }),
    });
    assert.deepEqual(settled, { ran: false, state: "confirmed" });
    assert.equal(sent, 1);
  });
});

describe("a job that runs while its repository is renamed", () => {
  const rename = (): Promise<unknown> =>
    stores(seeding).threads.ensure(RENAMED, "octo-org/sprockets", 1, "101");
  const running = async (): Promise<{ s: Stores; lease: Lease }> => {
    await reset();
    const seeds = stores(seeding);
    await seeds.threads.ensure(KEY, "octo-org/widgets", 1, "101");
    await claimedJob(seeds);
    return { s: holding(await lease("hail-a")), lease: claimed() };
  };
  const jobs = async (): Promise<unknown[]> =>
    (await testDb.db.query("SELECT thread_key, state, attempts FROM job ORDER BY id")).rows;

  it("loses its lease and is queued again under the new key, with its attempt", async () => {
    const { s, lease: old } = await running();
    await rename();
    assert.deepEqual(await jobs(), [{ thread_key: RENAMED, state: "queued", attempts: 0 }]);
    assert.equal(await s.jobs.heartbeat(old), false);
    assert.equal(await s.jobs.finish(old, { kind: "done", summary: "ok" }), false);
    const again = await s.jobs.claim({ workerId: "w2" });
    assert.equal(again?.job.threadKey, RENAMED);
    assert.deepEqual(again.job.payload, MERGE.payload);
    const spent = await testDb.db.query("SELECT used FROM retry_budget WHERE counter = 'claim'");
    assert.deepEqual(spent.rows, [{ used: 1 }], "only the second claim counts");
  });

  it("ends when a queued job already carries the same work", async () => {
    await running();
    await queued(stores(seeding));
    await rename();
    assert.deepEqual(await jobs(), [
      { thread_key: RENAMED, state: "done", attempts: 1 },
      { thread_key: RENAMED, state: "queued", attempts: 0 },
    ]);
  });

  it("does not send what it had only reserved, and the next run can at once", async () => {
    const { s, lease: old } = await running();
    await s.effects.reserve(...EFFECT, HEAD);
    await rename();
    await assert.rejects(s.effects.markAttempted(...EFFECT, old), ThreadRenamedError);
    const taken = await s.effects.reserve(RENAMED, EFFECT[1], EFFECT[2], HEAD);
    assert.deepEqual(taken, { reserved: true });
  });

  it("does not send again what it had sent: the next run finds it by its probe", async () => {
    const { s, lease: old } = await running();
    let sent = 0;
    const send = async (): Promise<void> => {
      sent += 1;
      await rename();
    };
    await assert.rejects(s.effects.once(...EFFECT, send, { lease: old }), ThreadRenamedError);
    const settled = await s.effects.once(RENAMED, EFFECT[1], EFFECT[2], send, {
      probe: () => Promise.resolve({ happened: true }),
    });
    assert.deepEqual(settled, { ran: false, state: "confirmed" });
    assert.equal(sent, 1);
  });

  it("keeps the patch of the run that the rename interrupted, for its own pull request", async () => {
    const { s } = await running();
    // As in a worker: the job's lease covers the key the job was claimed under and no other.
    const held = await lease("hail-a");
    const job = stores(ownershipWriteFence((key) => (key === KEY ? held : null)));
    await rename();
    assert.equal((await saved(job)).threadKey, RENAMED);
    assert.equal((await s.artifacts.latestOpen(RENAMED))?.id, "w1");
    assert.equal(await s.artifacts.latestOpen(KEY), null);
    assert.equal(await s.artifacts.take("w1", "run-2", new Date()), true);
  });

  it("never gives that patch to the repository that took the name", async () => {
    const { s } = await running();
    // The thread has stepped aside: its new name has not been seen yet.
    await stores(seeding).threads.ensure(KEY, "octo-org/widgets", 1, "202");
    assert.equal((await saved(s)).threadKey, "id:101#1");
    await rename();
    assert.equal((await s.artifacts.latestOpen(RENAMED))?.id, "w1");
    assert.equal(await s.artifacts.latestOpen(KEY), null);
    const stranger = holding(await lease("hail-c", `${REPO}-other`));
    await testDb.db.query("TRUNCATE preserved_work");
    await assert.rejects(saved(stranger), ThreadRenamedError);
    assert.equal(await s.artifacts.latestOpen(RENAMED), null);
  });

  it("cannot write even when a job of the repository that took the name is running", async () => {
    const { s } = await running();
    await rename();
    await testDb.db.query("TRUNCATE job");
    await stores(seeding).jobs.enqueue({ ...NEXT, dedupeKey: "taken" });
    assert.equal((await s.jobs.claim({ workerId: "w3" }))?.job.threadKey, KEY);
    await assert.rejects(s.optIns.open(KEY, AT), ThreadRenamedError, "the old worker");
    const other = holding(await lease("hail-b", OTHER_REPO));
    await other.optIns.open(KEY, AT);
    await other.threads.settleKey(KEY, "octo-org/widgets", 1, "202");
    assert.equal(await other.threads.get(KEY), null, "nothing was left there, so nothing is made");
    await other.threads.ensure(KEY, "octo-org/widgets", 1, "202");
    await other.threads.beginCycle(KEY, 0);
    await assert.rejects(s.threads.beginCycle(KEY, 1), ThreadRenamedError);
    await assert.rejects(s.threads.ensure(KEY, "octo-org/widgets", 1, "202"), ThreadRenamedError);
    await s.threads.beginCycle(RENAMED, 0);
  });

  it("can write once the key is settled, when the repository has its old name back", async () => {
    const { s } = await running();
    await rename();
    await assert.rejects(s.optIns.open(KEY, AT), ThreadRenamedError);
    await s.threads.settleKey(KEY, "octo-org/widgets", 1, "101");
    await s.optIns.open(KEY, AT);
    assert.equal(await s.threads.get(RENAMED), null);
  });

  it("settles a key that another repository left, and touches nothing when it is settled", async () => {
    await running();
    const other = holding(await lease("hail-b", OTHER_REPO));
    await assert.rejects(other.optIns.open(KEY, AT), ThreadRenamedError);
    await other.threads.settleKey(KEY, "octo-org/widgets", 1, "202");
    assert.equal((await other.threads.get(KEY))?.repoId, "202");
    await other.optIns.open(KEY, AT);
    const before = await contents();
    await other.threads.settleKey(KEY, "octo-org/widgets", 1, "202");
    assert.equal(await contents(), before);
  });

  it("teaches a thread its repository's id, which a later rename needs", async () => {
    await reset();
    await thread(stores(seeding));
    const s = holding(await lease("hail-a"));
    await s.threads.settleKey(KEY, "octo-org/widgets", 1, "101");
    assert.equal((await s.threads.get(KEY))?.repoId, "101");
  });
});

describe("a repository takes the name of a renamed one", () => {
  const db = (): Stores => stores(seeding);
  const see = (key: string, id: string) =>
    db().threads.ensure(key, key.slice(0, key.indexOf("#")), 1, id);
  const ledger = async (key: string, repo: string): Promise<void> => {
    await testDb.db.query(
      `INSERT INTO usage_ledger (run_id, thread_key, repo, role, runner, state, estimated, started_at, expires_at)
       VALUES ('run-1', $1, $2, 'fixer', 'r1', 'reserved', true, now(), now())`,
      [key, repo],
    );
  };
  const charged = async (): Promise<unknown[]> =>
    (await testDb.db.query("SELECT thread_key, repo FROM usage_ledger")).rows;

  it("gets a thread of its own, and the renamed one finds everything again", async () => {
    await reset();
    await testDb.db.query("TRUNCATE usage_ledger, repo_name");
    await see(KEY, "101");
    await db().threads.beginCycle(KEY, 0);
    await held(db());
    await optedIn(db());
    await granted(db());
    await spent(db());
    await db().commandConsent.markStale(KEY);
    await db().steps.spend({ threadKey: KEY, headSha: HEAD, step: "fix.run" });
    await tried(db());
    await db().verdicts.record({
      ...{ threadKey: KEY, headSha: HEAD, source: "internal", verdict: "pass" },
      ...{ cycle: 1, detail: {} },
    });
    const parkedUnder = async (key: string): Promise<string[]> => {
      const found: string[] = [];
      for (const table of TABLES) {
        if (table === "build_result") continue;
        // Bound to the repository's immutable id and not to a name, so there is nothing to move.
        if (table === "scan_result") continue;
        const rows = await testDb.db.query(`SELECT 1 FROM ${table} WHERE thread_key = $1`, [key]);
        if (rows.rowCount > 0) found.push(table);
      }
      return found;
    };
    await ledger(KEY, "octo-org/widgets");
    const all = await parkedUnder(KEY);
    assert.equal(all.length, 11, all.join(", "));

    const other = await see(KEY, "202");
    assert.deepEqual([other.threadKey, other.repoId, other.cycle], [KEY, "202", 0]);
    assert.deepEqual(await parkedUnder(KEY), ["thread"], "nothing is inherited");
    assert.deepEqual(await charged(), [{ thread_key: "id:101#1", repo: "id:101" }]);

    const back = await see(RENAMED, "101");
    assert.deepEqual([back.threadKey, back.repoId, back.cycle], [RENAMED, "101", 1]);
    assert.deepEqual(await parkedUnder(RENAMED), all);
    assert.deepEqual(await charged(), [{ thread_key: RENAMED, repo: "octo-org/sprockets" }]);
    assert.equal((await db().threads.get(KEY))?.repoId, "202");
  });

  it("leaves the job that says so, and what is queued under the name, where they are", async () => {
    await reset();
    await see(KEY, "101");
    await claimedJob(db());
    await db().jobs.enqueue(NEXT);
    await see(KEY, "202");
    const rows = await testDb.db.query("SELECT thread_key, state FROM job ORDER BY id");
    assert.deepEqual(rows.rows, [
      { thread_key: KEY, state: "claimed" },
      { thread_key: KEY, state: "queued" },
    ]);
    assert.equal(await db().jobs.finish(claimed(), { kind: "done", summary: "ok" }), true);
  });

  it("does not have its next job merged into one of the renamed repository", async () => {
    await reset();
    await see(KEY, "101");
    await queued(db());
    // Already queued under the new name before the thread was seen there.
    await db().jobs.enqueue({ ...NEXT, dedupeKey: `${KEY}:fix` });
    await db().jobs.enqueue({ ...NEXT, threadKey: RENAMED, dedupeKey: `${RENAMED}:fix` });
    await see(RENAMED, "101");
    await queued(db());
    const rows = await testDb.db.query(
      "SELECT thread_key, dedupe_key FROM job WHERE state = 'queued' ORDER BY dedupe_key",
    );
    assert.deepEqual(rows.rows, [
      { thread_key: RENAMED, dedupe_key: `${RENAMED}:fix` },
      { thread_key: RENAMED, dedupe_key: `${RENAMED}:merge` },
      { thread_key: KEY, dedupe_key: `${KEY}:merge` },
    ]);
  });
});

describe("ownership fence: the expiry sweep", () => {
  const overdue = async (keys: readonly string[]): Promise<void> => {
    const { waits } = stores(seeding);
    for (const key of keys) await waits.wait(key, HEAD, "checks", ["checks"], PAST, RESUME);
  };

  it("takes the waits of repositories this instance holds and leaves the others", async () => {
    await reset();
    // More unowned threads than one page, all ahead of the owned one.
    await testDb.db.query(
      `INSERT INTO thread_wait (thread_key, head, reason, resume_on, expires_at, on_expiry)
       SELECT 'octo-org/gadgets#' || n, 'a', 'checks', '{checks}', now() - interval '1 hour', 'notice'
       FROM generate_series(1, 130) n`,
    );
    await overdue([KEY]);
    const held = await lease("hail-a");
    const { waits } = stores(
      ownershipWriteFence((key) => (key.startsWith("octo-org/widgets#") ? held : null)),
    );
    const taken = await waits.takeExpired(new Date(), 1);
    assert.deepEqual(
      taken.map((wait) => wait.threadKey),
      [KEY],
    );
    const jobs = await testDb.db.query(`SELECT thread_key FROM job`);
    assert.deepEqual(jobs.rows, [{ thread_key: KEY }]);
    const left = await testDb.db.query(`SELECT count(*)::int AS n FROM thread_wait`);
    assert.deepEqual(left.rows, [{ n: 130 }]);
  });

  it("takes nothing after a takeover", async () => {
    await reset();
    await overdue([KEY, OTHER_KEY]);
    const old = await lease("hail-a");
    const next = await takeover("hail-b");
    const before = await contents();
    assert.deepEqual(await holding(old).waits.takeExpired(new Date(), 10), []);
    assert.equal(await contents(), before);
    assert.equal((await holding(next).waits.takeExpired(new Date(), 10)).length, 2);
  });

  it("does not let one failing hand-over hold up the threads after it", async () => {
    await reset();
    const { waits } = stores(seeding);
    await waits.wait("", HEAD, "checks", ["checks"], new Date(PAST.getTime() - 1_000), RESUME);
    await overdue([KEY]);
    await assert.rejects(waits.takeExpired(new Date(), 10), /threadKey/u);
    assert.equal((await waits.list("")).length, 1);
    assert.equal((await waits.list(KEY)).length, 0);
  });
});
