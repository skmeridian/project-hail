// The handlers' state stores (opt-ins, limit grants, command consent, the
// verdict log, step budgets) against a real Postgres.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { Db } from "../../../src/core/db.js";
import { withDbRetry } from "../../../src/core/db.js";
import type { StateStoreOptions } from "../../../src/core/stateRows.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../../src/core/threads.js";
import type { VerdictRecord } from "../../../src/core/types.js";
import { PgVerdictLog } from "../../../src/core/verdictsPg.js";
import type { CommandConsentRecord } from "../../../src/pipeline/consent/index.js";
import {
  PgCommandConsentStore,
  PgLimitGrantStore,
  PgOptInStore,
  PgStepLedger,
} from "../../../src/pipeline/stores/index.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";

const KEY = "octo-org/widgets#7";
const T1 = "2026-01-02T03:04:05.000Z";
const T2 = "2026-01-03T03:04:05.000Z";
const TABLES = ["opt_in", "loop_start", "limit_grant", "command_consent", "verdict", "step_budget"];

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});

after(async () => {
  await testDb.close();
});

beforeEach(async () => {
  await testDb.db.query(`TRUNCATE thread, ${TABLES.join(", ")}`);
});

const fence = unfenced("store tests without an owner");

function stores(options: StateStoreOptions, db: Db = testDb.db) {
  return {
    optIns: new PgOptInStore(db, options),
    limitGrants: new PgLimitGrantStore(db, options),
    commandConsent: new PgCommandConsentStore(db, options),
    verdicts: new PgVerdictLog(db, options),
    steps: new PgStepLedger(db, options),
  };
}

const live = (db?: Db) => stores({ isShadow: () => false, fence }, db);
const shadow = (db?: Db) => stores({ isShadow: () => true, fence }, db);

/** A database whose first transaction commits and is then answered with a connection reset. */
function loseCommitOnce(inner: Db): Db {
  let armed = true;
  return {
    query: (text, params) => inner.query(text, params),
    transaction: async (fn) => {
      const result = await inner.transaction(fn);
      if (armed) {
        armed = false;
        throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      }
      return result;
    },
    retry: (safety, fn) =>
      withDbRetry(safety, fn, { attempts: 3, delayMs: 0, sleep: () => Promise.resolve() }),
    close: () => Promise.resolve(),
  };
}

const times = <T>(n: number, fn: (index: number) => Promise<T>): Promise<T[]> =>
  Promise.all(Array.from({ length: n }, (_, index) => fn(index)));

const grant = (commentId: string) => ({
  threadKey: KEY,
  head: "aaa",
  grantedBy: { id: "1001", login: "alice" },
  commentId,
});

const USE = { limit: "fix_rounds", amount: 1, historyLength: 3 };

const consent = (state: "on" | "off", at = T1): CommandConsentRecord => ({
  threadKey: KEY,
  state,
  by: "alice",
  byId: "1001",
  commentId: "55",
  at,
});

/** One whole consent refresh. */
async function refresh(
  store: PgCommandConsentStore,
  record: CommandConsentRecord | null,
  key = KEY,
): Promise<void> {
  assert.equal(await store.set(key, record, await store.markStale(key)), true);
}

const verdict = (
  extra: Partial<Omit<VerdictRecord, "recordedAt" | "seq">> = {},
): Omit<VerdictRecord, "recordedAt" | "seq"> => ({
  threadKey: KEY,
  headSha: "aaa",
  source: "internal",
  verdict: "changes",
  cycle: 1,
  detail: {},
  ...extra,
});

const step = (headSha: string, name = "fix.run") => ({ threadKey: KEY, headSha, step: name });

describe("PgOptInStore", () => {
  it("keeps the opt-in's time until it is closed, and the very first one for good", async () => {
    const { optIns } = live();
    assert.equal(await optIns.get(KEY), null);
    assert.deepEqual(await optIns.open(KEY, T1), { at: T1, stated: false });
    assert.deepEqual(await optIns.open(KEY, T2), { at: T1, stated: false });
    await optIns.close(KEY);
    await optIns.close(KEY);
    assert.equal(await optIns.get(KEY), null);
    assert.deepEqual(await optIns.open(KEY, T2), { at: T2, stated: false });
    assert.deepEqual(await optIns.get(KEY), { at: T2, stated: false, since: T1 });
  });

  it("takes an opt-in of an older worker, which knows no first time, for the first one", async () => {
    const { optIns } = live();
    await optIns.open(KEY, T1);
    await testDb.db.query("DELETE FROM loop_start");
    assert.deepEqual(await optIns.get(KEY), { at: T1, stated: false, since: T1 });
    await optIns.open(KEY, T2);
    await optIns.close(KEY);
    await optIns.open(KEY, T2);
    assert.deepEqual(await optIns.get(KEY), { at: T2, stated: false, since: T1 });
  });

  it("records who opted in, and keeps the first", async () => {
    const { optIns } = live();
    await optIns.open(KEY, T1, "1001");
    await optIns.open(KEY, T2, "1002");
    const rows = await testDb.db.query<{ by: string }>(`SELECT opted_in_by AS by FROM opt_in`);
    assert.deepEqual(rows.rows, [{ by: "1001" }]);
  });

  it("gives concurrent openers one time", async () => {
    const { optIns } = live();
    const opened = await times(8, (index) =>
      optIns.open(KEY, new Date(Date.parse(T1) + index * 1_000).toISOString()),
    );
    assert.equal(new Set(opened.map((entry) => entry.at)).size, 1);
    assert.equal((await optIns.get(KEY))?.at, opened[0]?.at);
  });

  it("keeps whether the code host stated the time, and takes a row without that for not stated", async () => {
    const { optIns } = live();
    assert.deepEqual(await optIns.open(KEY, T1, "u-mona", true), { at: T1, stated: true });
    assert.deepEqual(await optIns.open(KEY, T2), { at: T1, stated: true }, "the first one stays");
    assert.deepEqual(await optIns.get(KEY), { at: T1, stated: true, since: T1 });
    await optIns.close(KEY);
    // As a worker of the version before writes it.
    await testDb.db.query(
      "INSERT INTO opt_in (thread_key, shadow, opted_in_at) VALUES ($1, false, $2)",
      [KEY, T1],
    );
    assert.deepEqual(await optIns.get(KEY), { at: T1, stated: false, since: T1 });
  });

  it("does not count a shadow opt-in once live, but a shadow close ends the live one", async () => {
    await shadow().optIns.open(KEY, T1);
    assert.equal(await live().optIns.get(KEY), null);
    assert.deepEqual(await live().optIns.open(KEY, T2), { at: T2, stated: false });
    assert.deepEqual(await live().optIns.get(KEY), { at: T2, stated: false, since: T2 });
    assert.deepEqual(await shadow().optIns.get(KEY), { at: T1, stated: false, since: T1 });
    await shadow().optIns.close(KEY);
    assert.equal(await live().optIns.get(KEY), null);
    assert.equal(await shadow().optIns.get(KEY), null);
  });
});

describe("PgLimitGrantStore", () => {
  it("records one grant per comment and tells exactly one of several callers", async () => {
    const { limitGrants } = live();
    const told = await times(8, () => limitGrants.grant(grant("1")));
    assert.equal(told.filter(Boolean).length, 1);
    assert.equal(await limitGrants.grant(grant("2")), true);
    const stored = await limitGrants.list(KEY);
    assert.deepEqual(
      stored.map(({ grantedAt, ...rest }) => [grantedAt instanceof Date, rest]),
      [
        [true, { ...grant("1"), use: null }],
        [true, { ...grant("2"), use: null }],
      ],
    );
  });

  it("still reports a grant as new when the answer to its write was lost", async () => {
    assert.equal(await live(loseCommitOnce(testDb.db)).limitGrants.grant(grant("1")), true);
    assert.equal((await live().limitGrants.list(KEY)).length, 1);
    assert.equal(await live(loseCommitOnce(testDb.db)).limitGrants.grant(grant("1")), false);
  });

  it("is spent exactly once, whoever asks", async () => {
    const { limitGrants } = live();
    await limitGrants.grant(grant("1"));
    const spent = await times(8, () => limitGrants.use(KEY, "1", USE));
    assert.equal(spent.filter(Boolean).length, 1);
    assert.equal(await limitGrants.use(KEY, "1", { ...USE, limit: "other" }), false);
    assert.equal(await limitGrants.use(KEY, "unknown", USE), false);
    assert.equal(await limitGrants.grant(grant("1")), false, "the comment cannot grant again");
    assert.deepEqual((await limitGrants.list(KEY))[0]?.use, USE);
  });

  it("reports a grant as spent by this call when the answer to its write was lost", async () => {
    await live().limitGrants.grant(grant("1"));
    assert.equal(await live(loseCommitOnce(testDb.db)).limitGrants.use(KEY, "1", USE), true);
    assert.equal(await live(loseCommitOnce(testDb.db)).limitGrants.use(KEY, "1", USE), false);
  });

  it("does not spend a live grant in shadow mode", async () => {
    await live().limitGrants.grant(grant("1"));
    assert.equal(await shadow().limitGrants.use(KEY, "1", USE), false);
    assert.equal(await live().limitGrants.use(KEY, "1", USE), true);
  });

  it("does not raise a live limit with a shadow grant", async () => {
    assert.equal(await shadow().limitGrants.grant(grant("1")), true);
    assert.deepEqual(await live().limitGrants.list(KEY), []);
    assert.equal(await live().limitGrants.grant(grant("1")), true);
  });
});

describe("PgCommandConsentStore", () => {
  it("is stale from markStale until the next set, keeping the record", async () => {
    const { commandConsent } = live();
    assert.deepEqual(await commandConsent.get(KEY), { record: null, stale: false });
    await commandConsent.markStale(KEY);
    assert.deepEqual(await commandConsent.get(KEY), { record: null, stale: true });
    await refresh(commandConsent, consent("on"));
    assert.deepEqual(await commandConsent.get(KEY), { record: consent("on"), stale: false });
    await commandConsent.markStale(KEY);
    await commandConsent.markStale(KEY);
    assert.deepEqual(await commandConsent.get(KEY), { record: consent("on"), stale: true });
    await refresh(commandConsent, null);
    assert.deepEqual(await commandConsent.get(KEY), { record: null, stale: false });
  });

  it("never lets a slow refresh restore an older on over a newer off", async () => {
    const { commandConsent } = live();
    const slow = await commandConsent.markStale(KEY);
    const newer = await commandConsent.markStale(KEY);
    // Both orders: while the newer refresh still runs, and after it stored its answer.
    assert.equal(await commandConsent.set(KEY, consent("on"), slow), false);
    assert.equal((await commandConsent.get(KEY)).stale, true);
    assert.equal(await commandConsent.set(KEY, consent("off", T2), newer), true);
    assert.equal(await commandConsent.set(KEY, consent("on"), slow), false);
    const kept = { record: consent("off", T2), stale: false };
    assert.deepEqual(await commandConsent.get(KEY), kept);
  });

  it("keeps the off of the newest of many concurrent refreshes", async () => {
    const { commandConsent } = live();
    for (let round = 0; round < 5; round += 1) {
      const older = await times(6, () => commandConsent.markStale(KEY));
      assert.equal(new Set(older).size, 6, "every refresh has its own generation");
      const newest = await commandConsent.markStale(KEY);
      const stored = await Promise.all([
        ...older.map((generation) => commandConsent.set(KEY, consent("on"), generation)),
        commandConsent.set(KEY, consent("off", T2), newest),
      ]);
      assert.deepEqual(stored, [false, false, false, false, false, false, true]);
      assert.equal((await commandConsent.get(KEY)).record?.state, "off");
    }
  });

  it("stores nothing for a refresh that began in the other mode", async () => {
    const generation = await shadow().commandConsent.markStale(KEY);
    assert.equal(await live().commandConsent.set(KEY, consent("on"), generation), false);
    assert.equal((await live().commandConsent.get(KEY)).record, null);
  });

  it("does not take shadow consent for live consent", async () => {
    await shadow().commandConsent.markStale(KEY);
    await refresh(shadow().commandConsent, consent("on"));
    assert.deepEqual(await live().commandConsent.get(KEY), { record: null, stale: false });
  });

  it("does not resume on the live consent from before a time in shadow mode", async () => {
    await refresh(live().commandConsent, consent("on"));
    await refresh(shadow().commandConsent, consent("off", T2));
    assert.equal((await live().commandConsent.get(KEY)).stale, true);
    await refresh(live().commandConsent, consent("off", T2));
    assert.deepEqual(await live().commandConsent.get(KEY), {
      record: consent("off", T2),
      stale: false,
    });
  });
});

describe("PgVerdictLog", () => {
  it("returns every field it was given, and leaves absent ones absent", async () => {
    const { verdicts } = live();
    const full = verdict({
      verdict: "pass",
      detail: { findings: [{ path: "src/widget.ts", line: 3 }] },
      carriedFrom: "999",
      anchorHead: "998",
      runner: "r",
      model: "m",
      effort: "high",
      promptVersion: "p1",
      specLines: ["Spec: a", "Spec: b"],
      coverage: { filesInDiff: 2, filesRead: 1, truncated: true },
    });
    await verdicts.record(verdict());
    await verdicts.record(full);
    const [first, second] = await verdicts.history(KEY);
    assert.ok(first !== undefined && second !== undefined);
    assert.deepEqual(first, { ...verdict(), seq: 1, recordedAt: first.recordedAt });
    assert.deepEqual(second, { ...full, seq: 2, recordedAt: second.recordedAt });
  });

  it("answers with the newest record per source at exactly the head asked for", async () => {
    const { verdicts } = live();
    await verdicts.record(verdict());
    await verdicts.record(verdict({ source: "other" }));
    await verdicts.record(verdict({ verdict: "pass" }));
    await verdicts.record(verdict({ headSha: "bbb" }));
    assert.deepEqual(
      (await verdicts.atHead(KEY, "aaa")).map((row) => [row.source, row.verdict, row.seq]),
      [
        ["internal", "pass", 3],
        ["other", "changes", 2],
      ],
    );
    assert.equal((await verdicts.latest(KEY, "internal"))?.headSha, "bbb");
    assert.equal(await verdicts.latest(KEY, "nobody"), null);
    assert.deepEqual(await verdicts.atHead(KEY, "ccc"), []);
    assert.equal((await verdicts.history(KEY, "internal")).length, 3);
  });

  it("numbers concurrent appends without a gap or a duplicate", async () => {
    const { verdicts } = live();
    await times(12, (index) => verdicts.record(verdict({ cycle: index })));
    const seqs = (await verdicts.history(KEY)).map((row) => row.seq);
    assert.deepEqual(
      seqs,
      Array.from({ length: 12 }, (_, index) => index + 1),
    );
  });

  it("appends once when the answer to the write was lost", async () => {
    await live(loseCommitOnce(testDb.db)).verdicts.record(verdict());
    assert.equal((await live().verdicts.history(KEY)).length, 1);
  });

  it("never returns a shadow verdict once live", async () => {
    await shadow().verdicts.record(verdict({ verdict: "pass" }));
    const { verdicts } = live();
    assert.deepEqual(await verdicts.atHead(KEY, "aaa"), []);
    assert.equal(await verdicts.latest(KEY, "internal"), null);
    assert.deepEqual(await verdicts.history(KEY), []);
    await verdicts.record(verdict());
    assert.equal((await verdicts.latest(KEY, "internal"))?.seq, 1);
  });

  it("stores model text Postgres would refuse", async () => {
    const { verdicts } = live();
    await verdicts.record(verdict({ detail: { note: "a\u0000b\uD800c 😀" } }));
    assert.deepEqual((await verdicts.latest(KEY, "internal"))?.detail, {
      note: "a\uFFFDb\uFFFDc 😀",
    });
  });
});

describe("PgStepLedger", () => {
  it("counts per head and step, and gives concurrent spenders different counts", async () => {
    const { steps } = live();
    assert.equal(await steps.read(step("aaa")), 0);
    const counts = await times(10, () => steps.spend(step("aaa")));
    assert.deepEqual(
      counts.sort((a, b) => a - b),
      Array.from({ length: 10 }, (_, index) => index + 1),
    );
    await steps.spend(step("bbb"));
    await steps.spend(step("aaa", "review"));
    assert.equal(await steps.read(step("aaa")), 10);
    assert.deepEqual(await steps.byHead(KEY, "fix.run"), { aaa: 10, bbb: 1 });
  });

  it("does not spend twice when the answer was lost", async () => {
    await assert.rejects(live(loseCommitOnce(testDb.db)).steps.spend(step("aaa")), {
      retryClass: "transient",
    });
    assert.equal(await live().steps.read(step("aaa")), 1);
  });

  it("forgets one step at one head, also when asked twice", async () => {
    const { steps } = live();
    for (const key of [step("aaa"), step("bbb"), step("aaa", "review")]) await steps.spend(key);
    await shadow().steps.spend(step("aaa"));
    await steps.forgive(step("aaa"));
    await steps.forgive(step("aaa"));
    assert.equal(await steps.read(step("aaa")), 0);
    assert.equal(await steps.read(step("bbb")), 1);
    assert.equal(await steps.read(step("aaa", "review")), 1);
    assert.equal(await shadow().steps.read(step("aaa")), 1);
  });

  it("does not charge a live budget for shadow rounds", async () => {
    await shadow().steps.spend(step("aaa"));
    assert.equal(await live().steps.read(step("aaa")), 0);
    assert.deepEqual(await live().steps.byHead(KEY, "fix.run"), {});
    assert.equal(await live().steps.spend(step("aaa")), 1);
  });
});

describe("state stores: the fence", () => {
  it("runs before every write, in its transaction, and stops it", async () => {
    const fenced: string[] = [];
    const stale = stores({
      isShadow: () => false,
      fence: async (tx, threadKey) => {
        await tx.query("SELECT 1", []);
        fenced.push(threadKey);
        throw new Error("stale lease");
      },
    });
    const writes = [
      () => stale.optIns.open(KEY, T1),
      () => stale.optIns.close(KEY),
      () => stale.limitGrants.grant(grant("1")),
      () => stale.limitGrants.use(KEY, "1", USE),
      () => stale.commandConsent.markStale(KEY),
      () => stale.commandConsent.set(KEY, consent("on"), 1),
      () => stale.verdicts.record(verdict()),
      () => stale.steps.spend(step("aaa")),
    ];
    for (const write of writes) await assert.rejects(write(), /stale lease/u);
    assert.equal(fenced.length, writes.length);
    for (const table of TABLES) {
      const rows = await testDb.db.query(`SELECT 1 FROM ${table}`);
      assert.equal(rows.rowCount, 0, table);
    }
  });
});

describe("state stores: a renamed repository", () => {
  const OLD = "octo-org/gadgets#7";

  async function seedOld(): Promise<void> {
    const { optIns, limitGrants, commandConsent, verdicts, steps } = live();
    await new PgThreadStore(testDb.db, { fence }).ensure(OLD, "octo-org/gadgets", 7, "repo-42");
    await optIns.open(OLD, T1);
    await limitGrants.grant({ ...grant("1"), threadKey: OLD });
    await limitGrants.use(OLD, "1", USE);
    await refresh(commandConsent, { ...consent("on"), threadKey: OLD }, OLD);
    await verdicts.record(verdict({ threadKey: OLD, cycle: 1 }));
    await verdicts.record(verdict({ threadKey: OLD, cycle: 2 }));
    await steps.spend({ ...step("aaa"), threadKey: OLD });
  }

  const rename = () =>
    new PgThreadStore(testDb.db, { fence }).ensure(KEY, "octo-org/widgets", 7, "repo-42");

  it("takes its state along", async () => {
    await seedOld();
    await rename();
    const now = live();
    assert.deepEqual(await now.optIns.get(KEY), { at: T1, stated: false, since: T1 });
    assert.deepEqual(
      (await now.limitGrants.list(KEY)).map((entry) => entry.use),
      [USE],
    );
    assert.deepEqual((await now.commandConsent.get(KEY)).record, consent("on"));
    assert.equal((await now.verdicts.history(KEY)).length, 2);
    assert.equal(await now.steps.read(step("aaa")), 1);
    assert.equal(await now.optIns.get(OLD), null);
  });

  it("merges with what was already recorded under the new name", async () => {
    await seedOld();
    const now = live();
    await now.optIns.open(KEY, T2);
    await now.limitGrants.grant(grant("1"));
    await refresh(now.commandConsent, consent("off", T2));
    await now.verdicts.record(verdict({ cycle: 3 }));
    await now.verdicts.record(verdict({ cycle: 4 }));
    await now.verdicts.record(verdict({ cycle: 5 }));
    await now.steps.spend(step("aaa"));
    await rename();
    assert.deepEqual(await now.optIns.get(KEY), { at: T2, stated: false, since: T1 });
    assert.deepEqual(
      (await now.limitGrants.list(KEY)).map((entry) => entry.use),
      [USE],
    );
    assert.deepEqual((await now.commandConsent.get(KEY)).record, consent("off", T2));
    assert.deepEqual(
      (await now.verdicts.history(KEY)).map((row) => [row.seq, row.cycle]),
      [
        [1, 1],
        [2, 2],
        [3, 3],
        [4, 4],
        [5, 5],
      ],
    );
    assert.equal(await now.steps.read(step("aaa")), 2);
  });
});
