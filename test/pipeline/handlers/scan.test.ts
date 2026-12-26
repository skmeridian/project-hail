import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JobKind } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { exhaustedNotice } from "../../../src/cli/compose/exhaustedNotice.js";
import { GATE_WAIT_EFFECT, SCAN_WAIT_EFFECT } from "../../../src/pipeline/handlers/gate.js";
import {
  readScans,
  recordFailedScan,
  SCAN_ENDED_EFFECT,
  SCAN_TRY_EFFECT,
} from "../../../src/pipeline/handlers/scan.js";
import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const MINUTE = 60_000;

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  /** Runs the gate, whatever is queued for it. */
  gate(): Promise<RunReport>;
  /** Runs the scan that was queued first, as a worker with a workspace does when it is due. */
  scan(): Promise<RunReport>;
  queued(kind: JobKind): Promise<Job[]>;
}

/** A pull request that passes every condition except for scans that have no result yet. */
function scene(): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.world.secrets = "pending";
  h.world.vulnerabilities = "pending";
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  const queued = (kind: JobKind) => h.store.list({ states: ["queued"], kinds: [kind] });
  return {
    ...{ h, pr, queued },
    gate: async () => {
      await h.store.supersedeQueued(key, "test", ["run.merge"]);
      const { headSha } = await h.host.prs.get(pr.ref);
      return h.run(h.jobFor("run.merge", pr.ref, { headSha }));
    },
    scan: async () => {
      const job = (await queued("run.scan")).at(-1);
      assert.ok(job, "a scan is queued");
      const wait = job.availableAt.getTime() - h.clock.now().getTime();
      if (wait > 0) h.clock.advance(wait);
      // Queued again under its own key, so that the harness can claim it.
      const { kind, threadKey, payload, dedupeKey } = job;
      return h.run({ kind, threadKey, payload, dedupeKey: dedupeKey ?? "" });
    },
  };
}

/** What the retry command clears for the gate and the scans (`command.test.ts` shows that it does). */
async function retry(s: Scene): Promise<void> {
  const kinds = [GATE_WAIT_EFFECT, SCAN_WAIT_EFFECT, SCAN_ENDED_EFFECT, SCAN_TRY_EFFECT];
  for (const kind of [...kinds, NOTICE_EFFECT]) {
    await s.h.effects.clearHead(s.h.threadKey(s.pr.ref), kind, s.pr.headSha);
  }
}

/** The base branch moves: no stored result counts for the new tip. */
function moveBase(s: Scene, tip: string): void {
  s.h.scanRequest = tip;
  s.h.world.secrets = "pending";
  s.h.world.vulnerabilities = "pending";
}

const kinds = (jobs: readonly Job[]): JobKind[] => jobs.map((job) => job.kind).sort();
const reasons = (jobs: readonly Job[]): unknown[] =>
  jobs.filter((job) => job.kind === "run.notice").map((job) => job.payload["reason"]);

describe("run.scan: the scans as a job of their own", () => {
  it("the gate scans nothing: it asks for one job, waits with a reason, and is woken at once", async () => {
    const s = scene();
    const first = await s.gate();
    assert.equal(first.job.outcome?.reason, "secrets-clean-pending");
    assert.equal(s.h.scanJobs.length, 0);
    assert.deepEqual(kinds(first.queued), ["run.merge", "run.scan"]);
    const waits = await s.h.waits.list(s.h.threadKey(s.pr.ref));
    assert.equal(waits[0]?.reason, "secrets-clean-pending");
    await s.gate();
    assert.equal((await s.queued("run.scan")).length, 1, "one scan however often the gate looks");

    const { job } = await s.scan();
    assert.equal(job.outcome?.reason, "scanned");
    assert.deepEqual(
      s.h.scanJobs.map((ran) => [ran.threadKey, ran.jobId]),
      [[s.h.threadKey(s.pr.ref), job.id]],
      "what the scan creates has an owner",
    );
    const now = s.h.clock.now().getTime();
    const woken = (await s.queued("run.merge")).filter((next) => next.availableAt.getTime() <= now);
    assert.equal(woken.length, 1, "not held back by the look at the end of the wait");
    const after = await s.gate();
    assert.equal(after.job.outcome?.reason, "gate-pass");
    assert.deepEqual(reasons(after.queued), []);
  });

  it("asks for no second scan while one runs", async () => {
    const s = scene();
    const key = s.h.threadKey(s.pr.ref);
    const { repo } = s.pr.ref;
    const ask = async () =>
      (await readScans(s.h.stage, { host: s.h.deps.forges.get(repo.forgeId), repo }, key, s.pr))
        .ask;
    assert.equal((await ask())?.kind, "run.scan");
    await s.gate();
    await s.h.store.supersedeQueued(key, "test", ["run.merge"]);
    const claimed = await s.h.store.claim({ workerId: "host-a:1:g1", includeKinds: ["run.scan"] });
    assert.equal(claimed?.job.state, "claimed");
    assert.equal(await ask(), null);
  });

  it("asks for the comparison of the merges, and says when it was given up", async () => {
    const s = scene();
    Object.assign(s.h.world, { secrets: "clean", vulnerabilities: "clean" });
    const key = s.h.threadKey(s.pr.ref);
    const { repo } = s.pr.ref;
    const { facts } = s.h.stage;
    const merges = { head: s.pr.headSha, outcome: "pending" } as const;
    const scans = async (pull: PullRequest) => ({
      ...(await facts.scans(pull)),
      "base-changes": merges,
    });
    const deps = { ...s.h.stage, facts: { ...facts, scans } };
    const target = { host: s.h.deps.forges.get(repo.forgeId), repo };
    const asked = await readScans(deps, target, key, s.pr);
    assert.equal(asked.ask?.kind, "run.scan");
    assert.equal(asked["base-changes"]?.outcome, "pending");
    const wake = { headSha: s.pr.headSha, scanFailed: true };
    await recordFailedScan(deps, { ...target, pull: s.pr }, key, wake);
    const given = await readScans(deps, target, key, s.pr);
    assert.deepEqual(given["base-changes"], { ...merges, outcome: "unreadable", tried: true });
    assert.equal(given.ask, null);
  });

  it("runs again, once, when the worker that scanned has died", async () => {
    const s = scene();
    await s.gate();
    await s.h.store.supersedeQueued(s.h.threadKey(s.pr.ref), "test", ["run.merge"]);
    const dead = await s.h.store.claim({ workerId: "host-b:1:g1", includeKinds: ["run.scan"] });
    s.h.clock.advance(10 * MINUTE);
    assert.deepEqual((await s.h.store.reap(300)).requeued, [dead?.job.id]);
    await s.gate();
    const queued = await s.queued("run.scan");
    assert.deepEqual(
      queued.map((job) => job.id),
      [dead?.job.id],
      "the same job, and the gate asks for no other",
    );
    assert.equal((await s.scan()).job.outcome?.reason, "scanned");
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
  });

  it("when nothing scans, the wait ends in exactly one notice that says what to start", async () => {
    const s = scene();
    const start = s.h.clock.now().getTime();
    const { queued } = await s.gate();
    const look = queued.find((job) => job.kind === "run.merge");
    assert.equal(look?.availableAt.getTime(), start + 60 * MINUTE, "looked at when the wait ends");
    s.h.clock.advance(60 * MINUTE);
    const late = await s.gate();
    assert.deepEqual(reasons(late.queued), ["secrets-clean-pending-expired"]);
    assert.match(
      JSON.stringify(late.queued),
      /no worker with a workspace has completed it.*--capabilities agent/u,
    );
    await s.gate();
    assert.equal((await s.queued("run.notice")).length, 1);
    // A worker with a workspace that starts later still scans and wakes the gate.
    await s.scan();
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
  });

  it("a scan that fails is tried again, then ends in one notice, and is not asked for again", async () => {
    const s = scene();
    s.h.scanFinds = { secrets: "clean", vulnerabilities: "unreadable" };
    await s.gate();
    for (const delay of [5, 15]) {
      const { job, queued } = await s.scan();
      assert.equal(job.outcome?.reason, "scan-again");
      const next = queued.find((other) => other.kind === "run.scan");
      assert.equal(next?.availableAt.getTime(), s.h.clock.now().getTime() + delay * MINUTE);
      assert.equal((await s.gate()).job.outcome?.reason, "vulns-within-policy-pending");
    }
    assert.equal((await s.scan()).job.outcome?.reason, "scan-failed");
    assert.equal(s.h.scanJobs.length, 3);
    const { queued } = await s.gate();
    assert.deepEqual(reasons(queued), ["vulns-within-policy-failed"]);
    await s.gate();
    assert.equal((await s.queued("run.notice")).length, 1);
    assert.deepEqual(await s.queued("run.scan"), []);
  });

  /** Ends the queued scan for good, as the store does, with what is stored in the same write. */
  const useUp = async (s: Scene): Promise<void> => {
    const job = (await s.queued("run.scan")).at(-1);
    assert.ok(job);
    await s.h.store.supersedeQueued(job.threadKey, "test", ["run.scan"]);
    for (const next of exhaustedNotice(job, "attempts-exhausted")) await s.h.store.enqueue(next);
  };
  /** Runs what a used-up scan left for the gate. */
  const wake = async (s: Scene): Promise<RunReport> => {
    const job = (await s.queued("run.merge")).find((next) => next.payload["scanFailed"] === true);
    assert.ok(job, "the gate is woken");
    const { kind, threadKey, payload, dedupeKey } = job;
    await s.h.store.supersedeQueued(threadKey, "test", ["run.merge"]);
    return s.h.run({ kind, threadKey, payload, dedupeKey: dedupeKey ?? "" });
  };

  it("a scan job that is used up ends in one notice, from the gate, until a trusted retry", async () => {
    const s = scene();
    await s.gate();
    await useUp(s);
    assert.deepEqual(await s.queued("run.notice"), [], "none from the job itself");
    const woken = await wake(s);
    assert.deepEqual(reasons(woken.queued), ["secrets-clean-failed"]);
    s.h.clock.advance(120 * MINUTE);
    await s.gate();
    assert.equal((await s.queued("run.notice")).length, 1, "nor one at the end of the wait");
    assert.deepEqual(await s.queued("run.scan"), []);
    await retry(s);
    await s.gate();
    assert.equal((await s.queued("run.scan")).length, 1);
  });

  it("a scan that fails after the gate stopped waiting for it adds no second notice", async () => {
    const s = scene();
    await s.gate();
    s.h.clock.advance(60 * MINUTE);
    const notice = (await s.gate()).queued.find((job) => job.kind === "run.notice");
    assert.equal(notice?.payload["reason"], "secrets-clean-pending-expired");
    const { kind, threadKey, payload, dedupeKey } = notice;
    await s.h.run({ kind, threadKey, payload, dedupeKey: dedupeKey ?? "" });
    const posted = s.h.host.writes().length;
    assert.ok(posted > 0);
    await useUp(s);
    const woken = await wake(s);
    assert.equal(woken.job.outcome?.reason, "secrets-clean-failed");
    assert.deepEqual(await s.queued("run.notice"), []);
    assert.equal(s.h.host.writes().length, posted);
  });

  /** Posts the notice that is queued, and answers its reason. */
  const post = async (s: Scene): Promise<unknown> => {
    const [notice, ...more] = await s.queued("run.notice");
    assert.ok(notice);
    assert.deepEqual(more, []);
    const { kind, threadKey, payload, dedupeKey } = notice;
    await s.h.run({ kind, threadKey, payload, dedupeKey: dedupeKey ?? "" });
    return payload["reason"];
  };

  it("takes the notice back, once, when the scans finish clean after it", async () => {
    const s = scene();
    const key = s.h.threadKey(s.pr.ref);
    const terminal = () => s.h.effects.has(key, TERMINAL_NOTICE_EFFECT, s.pr.headSha);
    await s.gate();
    s.h.clock.advance(60 * MINUTE);
    await s.gate();
    assert.equal(await post(s), "secrets-clean-pending-expired");
    assert.equal(await terminal(), true);

    await s.scan();
    const passed = await s.gate();
    assert.equal(passed.job.outcome?.reason, "gate-pass");
    assert.equal(await terminal(), false, "nobody has to act any more");
    assert.equal(await post(s), "scans-finished");
    const target = { kind: "pr" as const, ...s.pr.ref };
    assert.match(s.h.host.peekComments(target).at(-1)?.body ?? "", /no longer applies/u);
    await s.gate();
    assert.deepEqual(await s.queued("run.notice"), []);

    // The result grows too old and no worker is there any more: that is said, once, and is then the last word.
    moveBase(s, "base-2");
    await s.gate();
    s.h.clock.advance(60 * MINUTE);
    await s.gate();
    assert.equal(await post(s), "secrets-clean-pending-expired-again");
    await s.gate();
    assert.deepEqual(await s.queued("run.notice"), []);
  });

  it("takes nothing back when a late scan finds something, or when nobody was told", async () => {
    const late = scene();
    late.h.scanFinds = { secrets: "blocked", vulnerabilities: "clean" };
    await late.gate();
    late.h.clock.advance(60 * MINUTE);
    await late.gate();
    await post(late);
    await late.scan();
    await late.gate();
    assert.notEqual(await post(late), "scans-finished");
    const quiet = scene();
    await quiet.gate();
    await quiet.scan();
    await quiet.gate();
    assert.deepEqual(await quiet.queued("run.notice"), []);
  });

  it("takes the notice back when the late scan of the CI scripts asks for an approval only", async () => {
    const s = scene();
    s.h.scripts = { stored: "pending", finds: "blocked", found: ["ci/build.sh"] };
    await s.gate();
    s.h.clock.advance(60 * MINUTE);
    await s.gate();
    await post(s);
    await s.scan();
    assert.equal(reasons((await s.gate()).queued)[0], "scans-finished");
  });

  it("in shadow mode the row of a second stop names the notice that was told for it", async () => {
    const s = scene();
    s.h.mode = "shadow";
    await s.gate();
    s.h.clock.advance(60 * MINUTE);
    await s.gate();
    await post(s);
    await s.scan();
    await s.gate();
    assert.equal(await post(s), "scans-finished");
    moveBase(s, "base-2");
    await s.gate();
    s.h.clock.advance(60 * MINUTE);
    await s.gate();
    const again = "secrets-clean-pending-expired-again";
    assert.equal(await post(s), again);
    await s.gate();
    const row = await s.h.shadowDecisions.read(s.h.threadKey(s.pr.ref), s.pr.headSha);
    assert.deepEqual([row?.because[0]?.reason, row?.notice?.reason], [again, again]);
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("in shadow mode a failure that was told already is still what the pull request's row says", async () => {
    const s = scene();
    s.h.mode = "shadow";
    await s.gate();
    s.h.clock.advance(60 * MINUTE);
    const notice = (await s.gate()).queued.find((job) => job.kind === "run.notice");
    assert.ok(notice);
    const { kind, threadKey, payload, dedupeKey } = notice;
    await s.h.run({ kind, threadKey, payload, dedupeKey: dedupeKey ?? "" });
    await useUp(s);
    await wake(s);
    assert.deepEqual(await s.queued("run.notice"), []);
    const row = await s.h.shadowDecisions.read(threadKey, s.pr.headSha);
    assert.equal(row?.outcome, "would-not-merge");
    assert.equal(row.because[0]?.reason, "secrets-clean-failed");
    assert.equal(row.notice?.reason, "secrets-clean-failed");
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("a used-up scan says nothing about a newer head, or while another scan is queued", async () => {
    const s = scene();
    await s.gate();
    const [scan] = await s.queued("run.scan");
    assert.ok(scan);
    const [left] = exhaustedNotice(scan, "claims-abandoned");
    assert.ok(left);
    await s.h.store.enqueue(left);
    assert.equal((await wake(s)).job.outcome?.reason, "secrets-clean-pending");
    assert.equal((await s.queued("run.scan")).length, 1);
    s.h.host.pushHead(s.pr.ref);
    await s.h.store.enqueue(left);
    assert.equal((await wake(s)).job.outcome?.reason, "secrets-clean-pending");
    assert.deepEqual(await s.queued("run.notice"), []);
  });

  it("scans again after a trusted retry and for a new head, not for another base", async () => {
    const s = scene();
    s.h.scanFinds = { secrets: "unreadable", vulnerabilities: "clean" };
    await s.gate();
    for (let tries = 0; tries < 3; tries += 1) await s.scan();
    await s.gate();
    moveBase(s, "base-2");
    assert.equal((await s.gate()).job.outcome?.reason, "secrets-clean-failed");
    assert.deepEqual(await s.queued("run.scan"), []);

    await retry(s);
    await s.gate();
    assert.equal((await s.queued("run.scan")).length, 1, "after a retry");

    const head = s.h.host.pushHead(s.pr.ref);
    await s.gate();
    const asked = (await s.queued("run.scan")).map((job) => job.payload["headSha"]);
    assert.deepEqual(asked, [head, s.pr.headSha], "not merged into the job of the old head");
    const { job } = await s.scan();
    assert.equal(job.outcome?.reason, "head-moved", "the old one scans nothing");
  });

  it("a base that moves before each scan ends does not restart the wait: a result, or one notice", async () => {
    const s = scene();
    const start = s.h.clock.now().getTime();
    const outran = async (tip: string): Promise<RunReport> => {
      s.h.clock.advance(12 * MINUTE);
      await s.scan();
      moveBase(s, tip);
      return s.gate();
    };
    await s.gate();
    for (const tip of ["base-2", "base-3", "base-4", "base-5"]) {
      assert.equal((await outran(tip)).job.outcome?.reason, "secrets-clean-pending");
    }
    const look = (await s.queued("run.merge")).map((job) => job.availableAt.getTime());
    assert.deepEqual(look, [start + 60 * MINUTE], "the end of the first wait");
    const over = await outran("base-6");
    assert.equal(over.job.outcome?.reason, "secrets-clean-pending-expired");
    const [notice, ...others] = await s.queued("run.notice");
    assert.ok(notice);
    assert.deepEqual(others, []);
    assert.match(JSON.stringify(notice.payload), /secret scan.*base branch moves faster.*retry/su);
    const { kind, threadKey, payload, dedupeKey } = notice;
    await s.h.run({ kind, threadKey, payload, dedupeKey: dedupeKey ?? "" });
    const posted = s.h.host.writes().length;
    // Later moves tell nothing more, also when the other scan is the one without a result.
    for (const tip of ["base-7", "base-8"]) {
      moveBase(s, tip);
      if (tip === "base-8") s.h.world.secrets = "clean";
      const later = await s.gate();
      assert.match(later.job.outcome?.reason ?? "", /-pending-expired$/u);
      assert.deepEqual(await s.queued("run.notice"), []);
    }
    assert.equal(s.h.host.writes().length, posted);
    await retry(s);
    assert.equal((await s.gate()).job.outcome?.reason, "vulns-within-policy-pending");
    await s.scan();
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
  });

  it("ends in the result when the base stops moving in time, and a later wait has its own time", async () => {
    const s = scene();
    await s.gate();
    for (const tip of ["base-2", "base-3", "base-4"]) {
      s.h.clock.advance(12 * MINUTE);
      await s.scan();
      moveBase(s, tip);
      await s.gate();
    }
    await s.scan();
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
    s.h.clock.advance(24 * 60 * MINUTE);
    s.h.world.vulnerabilities = "pending";
    s.h.scanRequest = "base-4, aged";
    assert.equal((await s.gate()).job.outcome?.reason, "vulns-within-policy-pending");
  });

  it("counts failed tries over all jobs of a head, until a scan completes", async () => {
    const s = scene();
    s.h.scanFinds = { secrets: "clean", vulnerabilities: "unreadable" };
    await s.gate();
    assert.equal((await s.scan()).job.outcome?.reason, "scan-again");
    // The later try is lost and the base moved: the job that is asked for next is the second try.
    await s.h.store.supersedeQueued(s.h.threadKey(s.pr.ref), "test", ["run.scan"]);
    moveBase(s, "base-2");
    await s.gate();
    assert.equal((await s.scan()).job.outcome?.reason, "scan-again");
    s.h.scanFinds = { secrets: "clean", vulnerabilities: "clean" };
    assert.equal((await s.scan()).job.outcome?.reason, "scanned");
    s.h.scanFinds = { secrets: "clean", vulnerabilities: "unreadable" };
    moveBase(s, "base-3");
    await s.gate();
    for (const reason of ["scan-again", "scan-again", "scan-failed"]) {
      assert.equal((await s.scan()).job.outcome?.reason, reason);
    }
  });

  it("scans nothing without consent", async () => {
    const s = scene();
    await s.gate();
    s.h.host.editPr(s.pr.ref, { labels: [] });
    const { job, queued } = await s.scan();
    assert.equal(job.outcome?.kind, "ignored");
    assert.equal(s.h.scanJobs.length, 0);
    assert.deepEqual(reasons(queued), []);
    assert.equal((await s.gate()).job.outcome?.kind, "ignored");
    assert.deepEqual(await s.queued("run.scan"), [], "and none is asked for");
  });

  it("ends in silence when the checkout found another head", async () => {
    const s = scene();
    await s.gate();
    await s.h.store.supersedeQueued(s.h.threadKey(s.pr.ref), "test", ["run.merge"]);
    s.h.scannedHead = "e".repeat(40);
    s.h.scanFinds = { secrets: "unreadable", vulnerabilities: "unreadable" };
    const { job, queued } = await s.scan();
    assert.equal(job.outcome?.reason, "head-moved");
    assert.deepEqual(queued, [], "no other try and no notice");
  });

  it("a scan that is not needed to succeed ends as not scanned, and a hit is told at once", async () => {
    const s = scene();
    s.h.scanFinds = { secrets: "clean", vulnerabilities: "not-scanned" };
    await s.gate();
    await s.scan();
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");

    const hit = scene();
    hit.h.scanFinds = { secrets: "blocked", vulnerabilities: "unreadable" };
    await hit.gate();
    await hit.scan();
    assert.deepEqual(reasons((await hit.gate()).queued), ["secrets-found"]);
  });

  it("what a shadow scan gave up on does not count once live", async () => {
    const s = scene();
    s.h.mode = "shadow";
    s.h.scanFinds = { secrets: "unreadable", vulnerabilities: "unreadable" };
    await s.gate();
    for (let tries = 0; tries < 3; tries += 1) await s.scan();
    await s.gate();
    assert.deepEqual(await s.queued("run.scan"), []);
    assert.deepEqual(s.h.host.writes(), []);
    s.h.mode = "live";
    await s.gate();
    assert.equal((await s.queued("run.scan")).length, 1);
  });
});
