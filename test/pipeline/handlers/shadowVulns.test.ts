// The vulnerability check of a stored fix: whose result counts, when it is made, and that nothing else can read it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { exhaustedNotice } from "../../../src/cli/compose/exhaustedNotice.js";
import type { Job, JobKind } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import type { ScanInput } from "../../../src/pipeline/gate/index.js";
import { UNPUSHED_SOURCE } from "../../../src/pipeline/handlers/reviewAtHead.js";
import {
  liveScan,
  SCAN_ENDED_EFFECT,
  SCAN_TRY_EFFECT,
} from "../../../src/pipeline/handlers/scan.js";
import { CHECK_FAILED, NOT_RUN } from "../../../src/pipeline/handlers/shadowGate.js";
import type { UnpushedVulnSource } from "../../../src/pipeline/handlers/shadowVulns.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const COMMIT = "c1".repeat(20);
const MINUTE = 60_000;
const CONDITION = "vulns-within-policy";
type Found = Awaited<ReturnType<UnpushedVulnSource["run"]>>;

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  /** What the check finds, and the limits it is under. A test changes it. */
  readonly check: { found: Found | Error; same: boolean; config: string; ran: string[] };
  /** Runs the gate of the stored fix, whatever is queued for it. */
  gate(payload?: Record<string, unknown>): Promise<{ reason: unknown; queued: readonly Job[] }>;
  /** Runs the queued scan as a worker with a workspace does when it is due. */
  scan(): Promise<{ reason: unknown; queued: readonly Job[] }>;
  queued(kind: JobKind): Promise<Job[]>;
  /** What the decision says about this one condition, and the commit that was looked at. */
  said(): Promise<unknown>;
}

/** A pull request whose stored fix has passed its review. The pushed head has the result `pushed`. */
async function scene(pushed: ScanInput["outcome"] = "pending"): Promise<Scene> {
  const h = createStageHarness({ stages: { internal: "required", external: "off" } });
  h.mode = "shadow";
  h.gateConfig = { ...h.gateConfig, internalReview: "required" };
  h.world.vulnerabilities = pushed;
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  for (const [kind, name, detail] of [
    ["fix-shadowed", pr.headSha, { commit: COMMIT }],
    ["shadow-scan", COMMIT, { outcome: "clean" }],
  ] as const) {
    await h.effects.reserve(key, kind, name);
    await h.effects.confirm(key, kind, name, { ...detail, shadow: true });
  }
  await h.verdicts.record({
    ...{ threadKey: key, headSha: COMMIT, source: UNPUSHED_SOURCE },
    ...{ verdict: "pass", cycle: 1, detail: { ...ON_MAIN, shadow: true } },
  });
  const check: Scene["check"] = { found: "clean", same: false, config: "one", ran: [] };
  const unpushedVulns: UnpushedVulnSource = {
    settingsOf: () => ({ config: check.config, maxAgeMs: 60 * MINUTE }),
    sameInput: (_key, commit, remote) =>
      Promise.resolve(check.same && commit === COMMIT && remote === pr.headSha),
    run: (_pull, commit) => {
      check.ran.push(commit);
      return check.found instanceof Error
        ? Promise.reject(check.found)
        : Promise.resolve(check.found);
    },
  };
  Object.assign(h.stage.facts, { unpushedVulns });
  const queued = (kind: JobKind) => h.store.list({ states: ["queued"], kinds: [kind] });
  const run = async (kind: JobKind, payload: Record<string, unknown>, name: string) => {
    const report = await h.run(h.jobFor(kind, pr.ref, payload as never, name));
    return { reason: report.job.outcome?.reason, queued: report.queued };
  };
  return {
    ...{ h, pr, key, check, queued },
    gate: async (payload = { headSha: pr.headSha, unpushedSha: COMMIT }) => {
      await h.store.supersedeQueued(key, "test", ["run.merge"]);
      return run("run.merge", payload, `gate-${String(h.events().length)}`);
    },
    scan: async () => {
      const [job] = await queued("run.scan");
      assert.ok(job, "a scan is queued");
      const wait = job.availableAt.getTime() - h.clock.now().getTime();
      if (wait > 0) h.clock.advance(wait);
      await h.store.supersedeQueued(key, "test", ["run.scan"]);
      return run("run.scan", job.payload, `scan-${String(h.events().length)}`);
    },
    said: async () => {
      const row = await h.shadowDecisions.read(key, pr.headSha);
      const of = (list: readonly { condition: string; reason: string }[] = []) =>
        list.filter(({ condition }) => condition === CONDITION).map(({ reason }) => reason);
      return {
        against: of(row?.because),
        open: of(row?.onlyIf),
        scanned: row?.vulnerabilities,
      };
    },
  };
}

const passed = (commit: string) => ({
  ...{ against: [], open: [], scanned: { commit, outcome: "clean" } },
});
const found = (commit: string) => ({
  ...{ against: ["vulns-blocked"], open: [], scanned: { commit, outcome: "blocked" } },
});
const open = (reason: string) => ({ against: [], open: [reason], scanned: undefined });
const about = (jobs: readonly Job[]) =>
  jobs.map(({ kind, payload }) => [kind, payload["headSha"], payload["unpushedSha"]]);

describe("the vulnerability check of a stored fix", () => {
  it("takes over the result of the pushed head when the fix changed no dependency file", async () => {
    for (const [outcome, says] of [
      ["clean", passed],
      ["blocked", found],
    ] as const) {
      const s = await scene(outcome);
      s.check.same = true;
      assert.equal((await s.gate()).reason, "shadow-decided");
      assert.deepEqual(await s.said(), says(s.pr.headSha), "the commit that was really scanned");
      assert.deepEqual([s.check.ran, await s.queued("run.scan")], [[], []]);
      assert.deepEqual(s.h.host.writes(), []);
    }
  });

  it("asks once for a scan of the stored commit otherwise, and decides when it has the result", async () => {
    for (const [outcome, says] of [
      ["clean", passed],
      ["blocked", found],
    ] as const) {
      // The opposite result of the pushed head must not show.
      const s = await scene(outcome === "clean" ? "blocked" : "clean");
      s.check.found = outcome;
      const first = await s.gate();
      assert.equal(first.reason, "scan-first");
      assert.equal(await s.h.shadowDecisions.read(s.key, s.pr.headSha), null, "nothing yet");
      const asked = await s.queued("run.scan");
      assert.deepEqual(about(asked), [["run.scan", s.pr.headSha, COMMIT]]);
      await s.gate();
      assert.equal((await s.queued("run.scan")).length, 1, "one job however often it looks");

      const scanned = await s.scan();
      assert.deepEqual([scanned.reason, s.check.ran], ["scanned", [COMMIT]]);
      assert.deepEqual(about(await s.queued("run.merge")), [["run.merge", s.pr.headSha, COMMIT]]);
      assert.equal((await s.gate()).reason, "shadow-decided");
      assert.deepEqual(await s.said(), says(COMMIT));
      assert.equal(s.h.scanJobs.length, 0, "the pushed head was not scanned for it");
      assert.deepEqual(s.h.host.writes(), []);
    }
  });

  it("scans when the pushed head has no result to take over, whatever the fix changed", async () => {
    for (const pushed of ["pending", "unreadable"] as const) {
      const s = await scene(pushed);
      s.check.same = true;
      assert.equal((await s.gate()).reason, "scan-first", pushed);
    }
  });

  it("uses its own result as long as a live gate would, and only under the same settings", async () => {
    const s = await scene();
    await s.gate();
    await s.scan();
    s.h.clock.advance(59 * MINUTE);
    assert.equal((await s.gate()).reason, "shadow-decided");
    s.h.clock.advance(MINUTE);
    assert.equal((await s.gate()).reason, "scan-first", "too old, counted from the scan");
    s.check.found = "blocked";
    await s.scan();
    await s.gate();
    assert.deepEqual(await s.said(), found(COMMIT), "the later result takes its place");
    s.check.config = "two";
    assert.equal((await s.gate()).reason, "scan-first");
  });

  it("a repeated job scans nothing again and still wakes the gate", async () => {
    const s = await scene();
    const [job] = (await s.gate()).queued.filter(({ kind }) => kind === "run.scan");
    assert.ok(job);
    await s.scan();
    const again = await s.h.run(s.h.jobFor("run.scan", s.pr.ref, job.payload, "again"));
    assert.equal(again.job.outcome?.reason, "nothing-to-scan");
    assert.deepEqual(s.check.ran, [COMMIT]);
    assert.equal((await s.queued("run.merge")).length > 0, true);
  });

  it("is tried three times; then the condition stays open and never passes, until a trusted retry", async () => {
    const s = await scene();
    s.check.found = "unreadable";
    await s.gate();
    for (const minutes of [5, 15]) {
      const before = s.h.clock.now().getTime();
      const { reason, queued } = await s.scan();
      assert.equal(reason, "scan-again");
      const next = queued.find(({ kind }) => kind === "run.scan");
      assert.equal(next?.availableAt.getTime(), s.h.clock.now().getTime() + minutes * MINUTE);
      assert.ok(s.h.clock.now().getTime() >= before);
      assert.equal((await s.gate()).reason, "scan-first", "it is on its way");
    }
    assert.equal((await s.scan()).reason, "scan-failed");
    assert.equal((await s.gate()).reason, "shadow-decided");
    assert.deepEqual(await s.said(), open(CHECK_FAILED));
    const row = await s.h.shadowDecisions.read(s.key, s.pr.headSha);
    assert.notEqual(row?.outcome, "would-merge");
    assert.deepEqual([s.check.ran.length, await s.queued("run.scan")], [3, []]);
    // The retry command clears these two for the pushed head (`command.test.ts`).
    for (const kind of [SCAN_ENDED_EFFECT, SCAN_TRY_EFFECT]) {
      await s.h.effects.clearHead(s.key, kind, s.pr.headSha);
    }
    assert.equal((await s.gate()).reason, "scan-first");
  });

  it("refuses on its own result, and a clean one still waits for the comparison of the base", async () => {
    for (const [result, outcome] of [
      ["clean", "would-merge-if"],
      ["blocked", "would-not-merge"],
      ["gone", "would-merge-if"],
    ] as const) {
      const s = await scene();
      Object.assign(s.h.world, { checks: "green", checksReason: "no-checks-allowed" });
      s.check.found = result;
      await s.gate();
      await s.scan();
      await s.gate();
      const row = await s.h.shadowDecisions.read(s.key, s.pr.headSha);
      assert.equal(row?.outcome, outcome);
      const open = row?.onlyIf ?? [];
      assert.ok(
        open.some((one) => one.condition === "lost-base-changes" && one.reason === NOT_RUN),
      );
      if (result === "clean") {
        assert.deepEqual(open, [{ condition: "lost-base-changes", reason: NOT_RUN }]);
        assert.deepEqual(row?.because, []);
      }
      if (result === "blocked") {
        assert.ok(row?.because.some((one) => one.condition === CONDITION));
      }
      assert.deepEqual(s.h.host.writes(), []);
    }
  });

  it("a stored commit that is gone is not tried again", async () => {
    const s = await scene();
    s.check.found = "gone";
    await s.gate();
    assert.equal((await s.scan()).reason, "scan-failed");
    await s.gate();
    assert.deepEqual([await s.said(), s.check.ran.length], [open(CHECK_FAILED), 1]);
  });

  it("a scan job that dies wakes the gate of the same commit, which says that it failed", async () => {
    const s = await scene();
    await s.gate();
    const [job] = await s.queued("run.scan");
    assert.ok(job);
    await s.h.store.supersedeQueued(s.key, "test");
    const [wake, ...others] = exhaustedNotice(job, "claims-abandoned");
    assert.ok(wake);
    assert.deepEqual(others, []);
    assert.deepEqual(
      [wake.kind, wake.payload],
      ["run.merge", { headSha: s.pr.headSha, unpushedSha: COMMIT, scanFailed: true }],
    );
    assert.equal((await s.gate(wake.payload)).reason, "shadow-decided");
    assert.deepEqual(await s.said(), open(CHECK_FAILED));
    assert.deepEqual(await s.queued("run.notice"), [], "no notice of its own");
    // For a scan of the pushed head it stays as it was, under another key.
    const plain = { ...job, payload: { headSha: s.pr.headSha } };
    const [pushed] = exhaustedNotice(plain, "claims-abandoned");
    assert.deepEqual(pushed?.payload, { headSha: s.pr.headSha, scanFailed: true });
    assert.notEqual(pushed.dedupeKey, wake.dedupeKey);
  });

  it("a head that moved, a live repository or a lost consent leaves the commit unscanned", async () => {
    const cases: [string, unknown, (s: Scene) => unknown][] = [
      ["moved", "unpushed-left", (s) => s.h.host.pushHead(s.pr.ref)],
      ["live", "unpushed-left", (s) => (s.h.mode = "live")],
      [
        "consent",
        "no-consent",
        (s) => s.h.host.editPr(s.pr.ref, { labels: [] }, { id: "u-mona", login: "mona" }),
      ],
    ];
    for (const [name, reason, change] of cases) {
      const s = await scene();
      await s.gate();
      change(s);
      assert.equal((await s.scan()).reason, reason, name);
      assert.deepEqual(s.check.ran, [], name);
    }
    const s = await scene();
    s.check.found = "moved";
    await s.gate();
    assert.equal((await s.scan()).reason, "head-moved", "seen only at the checkout");
  });

  it("an error that is about the job, not the scan, ends the job and is no result", async () => {
    const s = await scene();
    s.check.found = new Error("this worker has no workspace to scan in");
    await s.gate();
    await s.scan();
    assert.equal(await s.h.shadowDecisions.read(s.key, s.pr.headSha), null);
  });

  it("says that nobody looks where nothing can, and passes only what is switched off", async () => {
    const s = await scene("clean");
    Object.assign(s.h.stage.facts, { unpushedVulns: undefined });
    await s.gate();
    assert.deepEqual(await s.said(), open(NOT_RUN));
    s.h.world.vulnerabilities = "not-scanned";
    await s.gate();
    assert.deepEqual(await s.said(), { against: [], open: [], scanned: undefined });
  });

  it("is never a result of the pushed head, not even when that very commit is pushed and live", async () => {
    const s = await scene();
    await s.gate();
    const { repo } = s.pr.ref;
    assert.ok(repo);
    assert.equal(await liveScan(s.h.stage, s.key, s.pr.headSha), undefined, "another scan");
    assert.ok(await liveScan(s.h.stage, s.key, s.pr.headSha, COMMIT));
    await s.scan();
    await s.gate();
    assert.deepEqual(await s.said(), passed(COMMIT));

    s.h.host.pushHead(s.pr.ref, COMMIT);
    s.h.mode = "live";
    await s.h.verdicts.record({
      ...{ threadKey: s.key, headSha: COMMIT, source: "internal" },
      ...{ verdict: "pass", cycle: 1, detail: ON_MAIN },
    });
    const { reason, queued } = await s.gate({ headSha: COMMIT });
    assert.equal(reason, "vulns-within-policy-pending");
    const scans = queued.filter(({ kind }) => kind === "run.scan");
    assert.deepEqual(about(scans), [["run.scan", COMMIT, undefined]], "it is scanned for real");
    assert.deepEqual(s.h.host.writes(), []);
  });
});
