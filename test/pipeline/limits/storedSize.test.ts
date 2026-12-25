import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import type { LoopQuestion } from "../../../src/pipeline/handlers/deps.js";
import { DEFAULT_LOOP_LIMITS } from "../../../src/pipeline/limits/loopTypes.js";
import { NOT_MEASURED_YET } from "../../../src/pipeline/limits/sizeTypes.js";
import type { ChangeMeasure, MeasuredPull } from "../../../src/pipeline/limits/sizeTypes.js";
import { SIZE_EFFECT, sizeReader } from "../../../src/pipeline/limits/storedSize.js";
import type { SizeReaderDeps } from "../../../src/pipeline/limits/storedSize.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryEffectLedger } from "../../fakes/memoryEffectLedger.js";

const THREAD = "octo-org/widgets#7";
const PR: ChangeMeasure = {
  changedLines: 12,
  files: 2,
  excludedLines: 40,
  excludedFiles: 1,
  largestFile: { path: "src/b.ts", changedLines: 9 },
  counted: [
    { path: "src/a.ts", changedLines: 3, linesBefore: null, linesAfter: 3 },
    { path: "src/b.ts", changedLines: 9, linesBefore: 20, linesAfter: 25 },
  ],
};

function setup() {
  const ledger = new MemoryEffectLedger(new FakeClock(new Date("2026-03-01T00:00:00Z")));
  const keys = new Set<string>();
  const effects: SizeReaderDeps["effects"] = {
    get: (threadKey, kind, key) => ledger.get(threadKey, kind, key),
    confirm: (threadKey, kind, key, detail) => {
      keys.add(key);
      return ledger.confirm(threadKey, kind, key, detail);
    },
  };
  const base = { branch: "main", sha: "base1" };
  const measured: string[] = [];
  const baseOf = () => Promise.resolve({ ...base });
  let answer: Awaited<ReturnType<NonNullable<SizeReaderDeps["measure"]>>> | null = null;
  const full = sizeReader({
    effects,
    baseOf,
    measure: (question) => {
      measured.push(question.headSha);
      const pull: MeasuredPull = { baseBranch: base.branch, baseSha: base.sha, pr: PR };
      return Promise.resolve(answer ?? pull);
    },
  });
  const short = sizeReader({ effects, baseOf });
  const ask = (
    reader: typeof full,
    over: Partial<LoopQuestion> = {},
    limits = DEFAULT_LOOP_LIMITS,
  ) => reader({ threadKey: THREAD, headSha: "h1", step: "review", ...over }, limits);
  return {
    base,
    measured,
    full,
    short,
    ask,
    ledger,
    keys,
    fail: (a: typeof answer) => (answer = a),
  };
}

describe("sizeReader", () => {
  it("measures once per base and head, and hands the stored figures back whole", async () => {
    const s = setup();
    assert.deepEqual(await s.ask(s.full), { pr: PR });
    assert.deepEqual(await s.ask(s.full, { step: "fix" }), { pr: PR });
    assert.deepEqual(await s.ask(s.short, { planning: true }), { pr: PR });
    assert.deepEqual(s.measured, ["h1"]);
    await s.ask(s.full, { headSha: "h2" });
    s.base.sha = "base2";
    await s.ask(s.full);
    assert.deepEqual(s.measured, ["h1", "h2", "h1"]);
    assert.deepEqual(await s.ask(s.short, { planning: true }), { pr: PR }, "the newest row stands");
  });

  it("measures nothing for a planning question, also where it could", async () => {
    const s = setup();
    assert.equal(await s.ask(s.full, { planning: true }), NOT_MEASURED_YET);
    assert.equal(await s.ask(s.short, { planning: true }), NOT_MEASURED_YET);
    await s.ask(s.full);
    s.base.sha = "base2";
    assert.equal(await s.ask(s.short, { planning: true }), NOT_MEASURED_YET, "another base tip");
    assert.deepEqual(s.measured, ["h1"]);
  });

  it("a job that runs a step gets no answer where nothing can be measured", async () => {
    const s = setup();
    for (const step of ["review", "fix", "external"] as const) {
      await assert.rejects(s.ask(s.short, { step }), TransientError);
    }
  });

  it("a request to an external reviewer accepts the same head at an earlier tip of the same branch", async () => {
    const s = setup();
    await s.ask(s.full);
    s.base.sha = "base2";
    assert.deepEqual(await s.ask(s.short, { step: "external" }), { pr: PR });
    await assert.rejects(s.ask(s.short, { step: "fix" }), TransientError);
    s.base.branch = "release";
    await assert.rejects(s.ask(s.short, { step: "external" }), TransientError);
  });

  it("stores no failure, and changed exclusions or a damaged row are measured again", async () => {
    const s = setup();
    const failed = { ...NOT_MEASURED_YET, unmeasured: "checkout-unreadable" } as const;
    s.fail(failed);
    assert.deepEqual(await s.ask(s.full), failed);
    s.fail(null);
    await s.ask(s.full);
    const size = { ...DEFAULT_LOOP_LIMITS.size, excludedPaths: ["gen/**"] };
    await s.ask(s.full, {}, { ...DEFAULT_LOOP_LIMITS, size });
    assert.equal(s.measured.length, 3);
    assert.equal(s.keys.size, 2);
    for (const key of s.keys) {
      const row = await s.ledger.get(THREAD, SIZE_EFFECT, key);
      await s.ledger.confirm(THREAD, SIZE_EFFECT, key, { ...row?.detail, files: "2" });
    }
    await s.ask(s.full);
    assert.equal(s.measured.length, 4);
  });
});
