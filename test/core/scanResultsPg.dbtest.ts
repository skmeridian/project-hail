// Remembered scan results against a real Postgres.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { SqlParam } from "../../src/core/db.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import type { ScanResult, ScanSubject } from "../../src/core/scanResultsPg.js";
import { PgScanResultStore } from "../../src/core/scanResultsPg.js";
import { scanResultContract } from "./scanResults.contract.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const KEY = "octo-org/widgets#7";
const HOUR = 3_600_000;
const SUBJECT: ScanSubject = {
  repoId: "https://forge.example#id:101",
  pr: 7,
  kind: "vulnerabilities",
  head: "a".repeat(40),
  base: "b".repeat(40),
  configHash: "config-1",
};
const CLEAN: ScanResult = { outcome: "clean", findings: [] };
const BLOCKED: ScanResult = {
  outcome: "blocked",
  findings: [{ rule: "private-key", path: "src/a.ts", line: 3 }],
};

let testDb: TestDb;
let store: PgScanResultStore;

before(async () => {
  testDb = await openTestDb();
  store = new PgScanResultStore(testDb.db, { fence: unfenced("store tests without an owner") });
});

after(async () => {
  await testDb.close();
});

beforeEach(async () => {
  await testDb.db.query("TRUNCATE scan_result");
});

const rows = async (): Promise<number> =>
  (await testDb.db.query("SELECT 1 FROM scan_result")).rows.length;

describe("PgScanResultStore", () => {
  it("keeps the scan of the scripts that CI calls", async () => {
    const scripts = { ...SUBJECT, kind: "scripts" } as const;
    const result = { outcome: "blocked", findings: [{ path: "release.sh" }] } as const;
    await store.save(KEY, scripts, result, 0);
    assert.deepEqual(await store.find(scripts), result);
  });

  it("keeps what the merges of the base left out, and what is known for any head", async () => {
    const merges = { ...SUBJECT, kind: "base-changes" } as const;
    const findings = [{ merge: "d".repeat(40), what: "lost", path: "src/a.ts" }];
    const kept = [{ merge: "d".repeat(40), lost: ["src/a.ts"] }];
    assert.equal(await store.kept(merges), null);
    await store.save(KEY, merges, { outcome: "blocked", findings }, 0, kept);
    assert.deepEqual(await store.find(merges), { outcome: "blocked", findings });
    assert.deepEqual(await store.kept({ ...merges, head: "c".repeat(40) } as typeof merges), kept);
    assert.equal(await store.kept({ ...merges, configHash: "config-2" }), null);
    assert.equal(await store.kept({ ...merges, pr: 8 }), null);
    await store.save(KEY, merges, { outcome: "clean", findings: [] }, 0);
    assert.equal(await store.kept(merges), null, "it goes with its scan");
  });

  it("returns a result only for exactly the subject it was made for", async () => {
    await store.save(KEY, SUBJECT, BLOCKED, 0);
    assert.deepEqual(await store.find(SUBJECT), BLOCKED);
    const others: Partial<ScanSubject>[] = [
      { repoId: "https://forge.example#id:102" },
      { pr: 8 },
      { kind: "secrets" },
      { head: "c".repeat(40) },
      { base: "c".repeat(40) },
      { configHash: "config-2" },
    ];
    for (const other of others) {
      assert.equal(await store.find({ ...SUBJECT, ...other }), null);
      assert.equal(await store.scannedAt({ ...SUBJECT, ...other }), null);
    }
  });

  it("does not return a result older than the maximum age", async () => {
    await store.save(KEY, SUBJECT, CLEAN, 25 * HOUR);
    assert.equal(await store.find(SUBJECT, 24 * HOUR), null);
    assert.deepEqual(await store.find(SUBJECT, 26 * HOUR), CLEAN);
    assert.deepEqual(await store.find(SUBJECT), CLEAN, "no maximum age was asked for");
    const first = await store.scannedAt(SUBJECT);
    assert.ok(first !== null, "told whatever its age");
    assert.equal(await store.scannedAt(SUBJECT), first);
    await store.save(KEY, SUBJECT, CLEAN, 0);
    assert.notEqual(await store.scannedAt(SUBJECT), first, "another scan");
    for (const bad of [0, -1, Number.NaN]) assert.equal(await store.find(SUBJECT, bad), null);
  });

  it("moves only a clean result to another base, and never makes it younger", async () => {
    const moved = { ...SUBJECT, base: "c".repeat(40) };
    await store.save(KEY, SUBJECT, CLEAN, 20 * HOUR);
    const at = await store.scannedAt(SUBJECT);
    assert.equal(await store.cleanAtOtherBase(SUBJECT), null, "this base, not another");
    for (const other of [{ head: "d".repeat(40) }, { configHash: "config-2" }, { pr: 8 }]) {
      assert.equal(await store.cleanAtOtherBase({ ...moved, ...other }), null);
      assert.equal(await store.moveToBase(KEY, { ...moved, ...other }, SUBJECT.base), false);
    }
    assert.equal(await store.cleanAtOtherBase(moved, 19 * HOUR), null, "too old");
    assert.equal(await store.cleanAtOtherBase(moved, 21 * HOUR), SUBJECT.base);
    assert.equal(await store.moveToBase(KEY, moved, "e".repeat(40)), false, "not the base it had");
    for (const time of ["first", "repeated"]) {
      assert.equal(await store.moveToBase(KEY, moved, SUBJECT.base), true, time);
    }
    assert.equal(await store.scannedAt(moved), at);
    assert.equal(await store.find(SUBJECT), null);
    await store.save(KEY, SUBJECT, BLOCKED, 0);
    assert.equal(await store.cleanAtOtherBase(moved), null, "a blocked result stays");
    assert.equal(await store.moveToBase(KEY, moved, SUBJECT.base), false);
  });

  it("keeps one row per pull request and kind, that of the scan that started last", async () => {
    await Promise.all(Array.from({ length: 8 }, () => store.save(KEY, SUBJECT, CLEAN, 0)));
    assert.equal(await rows(), 1);
    // A slow scan of an older head ends after the newer one.
    await store.save(KEY, { ...SUBJECT, head: "0".repeat(40) }, BLOCKED, HOUR);
    assert.deepEqual(await store.find(SUBJECT), CLEAN);
    await store.save(KEY, { ...SUBJECT, head: "d".repeat(40) }, BLOCKED, 0);
    assert.equal(await store.find(SUBJECT), null);
    assert.equal(await rows(), 1);
  });

  it("stores untrusted names that Postgres would refuse, cut to size", async () => {
    const path = `bad\0name\uD800${"x".repeat(1000)}`;
    await store.save(KEY, SUBJECT, { outcome: "blocked", findings: [{ path }] }, 0);
    const stored = (await store.find(SUBJECT))?.findings[0]?.["path"];
    assert.ok(typeof stored === "string");
    assert.match(stored, /^bad\uFFFDname\uFFFDx+$/u);
    assert.equal(stored.length, 300);
  });

  it("is pruned by retention", async () => {
    const day = 24 * HOUR;
    await store.save(KEY, SUBJECT, CLEAN, 31 * day);
    await store.save(KEY, { ...SUBJECT, pr: 8 }, CLEAN, day);
    const rules = retentionRules(DEFAULT_RETENTION_DAYS).filter(
      (rule) => rule.table === "scan_result",
    );
    const [result] = await runRetention(
      { query: (text, values) => testDb.db.query(text, values as SqlParam[] | undefined) },
      rules,
    );
    assert.equal(result?.rows, 1);
    assert.equal(await rows(), 1);
  });
});

scanResultContract("postgres", () => Promise.resolve(store));
