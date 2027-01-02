import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JobKind, NewJob } from "../../../src/core/types.js";
import { TransientError } from "../../../src/core/types.js";
import { HostError } from "../../../src/forge/types.js";
import type { Actor, PullRequest, ReviewThread } from "../../../src/forge/types.js";
import { UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import { holdWords } from "../../../src/util/holdTag.js";
import type { AnyPredicate } from "../../../src/pipeline/gate/evaluate.js";
import { executeJob, gateHandler, PARK_LOOK_MS } from "../../../src/pipeline/handlers/gate.js";
import type { LoopQuestion } from "../../../src/pipeline/handlers/deps.js";
import type { GateDeps } from "../../../src/pipeline/handlers/gateFacts.js";
import type { HandlerFactory } from "../../../src/pipeline/handlers/registry.js";
import {
  THREAD_REOPEN_EFFECT,
  THREAD_RESOLVE_EFFECT,
  THREAD_SETTLED_EFFECT,
} from "../../../src/pipeline/handlers/threadRecord.js";
import { composeGate } from "../../../src/policy/compose.js";
import {
  ruleAdvisories,
  ruleNoticePolicy,
  toRulePredicates,
} from "../../../src/policy/rules/index.js";
import type { RuleFacts } from "../../../src/policy/rules/index.js";
import { applyNoticeTemplates } from "../../../src/policy/rules.js";
import { BOT, MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { storeState } from "./parity.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const MINUTE = 60_000;
const kinds = (queued: readonly Job[]): JobKind[] => queued.map((job) => job.kind).sort();
/** A queued job as the harness takes it: enqueued again, it is the same job. */
const again = ({ kind, dedupeKey, payload }: Job, threadKey: string): NewJob => ({
  ...{ kind, threadKey, dedupeKey, payload },
});
const notices = (queued: readonly Job[]): Job[] => queued.filter((j) => j.kind === "run.notice");

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  run(): Promise<RunReport>;
}

/** Registers the gate alone, without a merge executor. */
const gateOnly = (stage: () => GateDeps): Partial<Record<JobKind, HandlerFactory>> => ({
  "run.merge": () => (ctx) => gateHandler(stage())(ctx),
});

/** Registers a merge executor that only ends its job. */
const withExecutor = (stage: () => GateDeps): Partial<Record<JobKind, HandlerFactory>> => ({
  "run.merge": () => (ctx) =>
    gateHandler(stage(), () => Promise.resolve({ kind: "done", reason: "stub", summary: "" }))(ctx),
});

function scene(
  setup: (h: StageHarness) => void = () => undefined,
  factories?: typeof withExecutor,
): Scene {
  const h = createStageHarness(
    { stages: { internal: "off", external: "off" } },
    undefined,
    factories,
  );
  setup(h);
  const pr = h.addOptedInPr();
  return {
    h,
    pr,
    key: h.threadKey(pr.ref),
    run: async () => {
      // The harness claims the oldest job of the kind: set aside what the last run queued for it.
      await h.store.supersedeQueued(h.threadKey(pr.ref), "test", ["run.merge"]);
      return h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }));
    },
  };
}

const internalRequired = (h: StageHarness): void => {
  h.stages = { internal: "required", external: "off" };
  h.gateConfig = { ...h.gateConfig, internalReview: "required" };
};

describe("run.merge handler: the gate", () => {
  it("pass: without a merge executor the gate decides and queues nothing nobody would handle", async () => {
    const s = scene(undefined, gateOnly);
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.kind, "done");
    assert.equal(job.outcome?.reason, "gate-pass");
    assert.deepEqual(queued, [], "no execute job and no notice");
    const { job: stray, queued: after } = await s.h.run(
      s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha, execute: true }, "execute"),
    );
    assert.equal(stray.outcome?.kind, "ignored");
    assert.equal(stray.outcome?.reason, "no-merge-executor");
    assert.deepEqual(after, []);
  });

  it("pass: enqueues the merge for the head it read, writes nothing, and a redelivery adds nothing", async () => {
    const s = scene(undefined, withExecutor);
    const head = s.h.host.pushHead(s.pr.ref);
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.reason, "gate-pass");
    assert.equal(queued.length, 1);
    assert.deepEqual(queued[0]?.payload, { headSha: head, execute: true });
    assert.deepEqual(s.h.host.writes(), []);
    const merge = queued[0];
    assert.ok(merge);
    const again = await s.h.store.enqueue(executeJob(s.key, head));
    assert.equal(again.jobId, merge.id, "one merge job however often the gate passes");
  });

  it("a queued merge of an older commit never stands in for the pass of a new one", async () => {
    const s = scene();
    const old = await s.h.store.enqueue(executeJob(s.key, "a".repeat(40)));
    const next = await s.h.store.enqueue(executeJob(s.key, "b".repeat(40)));
    assert.notEqual(old.jobId, next.jobId);
  });

  it("route: sends a missing review to its stage and findings to the fixer", async () => {
    const s = scene(internalRequired);
    const first = await s.run();
    assert.deepEqual(kinds(first.queued), ["run.internal-review"]);
    assert.equal(first.queued[0]?.payload["reason"], "no-review-at-head");
    await s.h.verdicts.record({
      threadKey: s.key,
      headSha: s.pr.headSha,
      source: "internal",
      verdict: "changes",
      cycle: 1,
      detail: ON_MAIN,
    });
    const second = await s.run();
    assert.deepEqual(kinds(second.queued), ["run.fixer", "run.internal-review"]);
  });

  it("refuse: a pass an older version recorded for declined findings lets nothing through", async () => {
    const s = scene(internalRequired);
    for (const [source, verdict] of [
      ["internal", "changes"],
      ["decline", "pass"],
    ] as const) {
      await s.h.verdicts.record({
        ...{ threadKey: s.key, headSha: s.pr.headSha, source, verdict },
        ...{ cycle: 1, detail: ON_MAIN },
      });
    }
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.reason, "review-changes");
    assert.deepEqual(kinds(queued), ["run.fixer"]);
  });

  it("route: a verdict for an earlier head does not count for the new one", async () => {
    const s = scene(internalRequired);
    await s.h.verdicts.record({
      threadKey: s.key,
      headSha: s.pr.headSha,
      source: "internal",
      verdict: "pass",
      cycle: 1,
      detail: ON_MAIN,
    });
    assert.equal((await s.run()).job.outcome?.reason, "gate-pass");
    s.h.host.pushHead(s.pr.ref);
    const { queued } = await s.run();
    assert.ok(kinds(queued).includes("run.internal-review"));
  });

  it("route: the loop governor's stop is one notice, not another round", async () => {
    const s = scene(internalRequired);
    s.h.governor = () => ({
      action: "stop",
      reason: "max-review-rounds",
      detail: "Limit reached.",
    });
    const { queued } = await s.run();
    assert.deepEqual(kinds(queued), ["run.notice"]);
    assert.equal(queued[0]?.payload["reason"], "max-review-rounds");
    assert.equal(queued[0]?.payload["notice"], "limit-reached");
  });

  it("route: a park at a limit tells people when it begins, once, and is not parked again", async () => {
    const s = scene(internalRequired);
    s.h.governor = () => ({
      ...{ action: "park", reason: "max-review-rounds", detail: "Limit reached." },
      until: new Date(s.h.clock.now().getTime() + 60_000),
    });
    const [notice, ...more] = (await s.run()).queued;
    assert.ok(notice);
    assert.deepEqual([notice.kind, more.length], ["run.notice", 0]);
    assert.equal(notice.payload["notice"], "limit-parked");
    assert.equal((await s.h.waits.list(s.key)).length, 1);
    await s.h.run(again(notice, s.key));
    s.h.clock.advance(61_000);
    assert.equal((await s.h.waits.takeExpired(s.h.clock.now(), 10)).length, 1);
    const [end, ...others] = await s.h.store.list({ states: ["queued"] });
    assert.deepEqual([end?.kind, others.length], ["run.notice", 0]);
    assert.ok(end);
    assert.equal((await s.h.run(again(end, s.key))).job.outcome?.reason, "already");
    assert.deepEqual(await s.h.waits.list(s.key), []);
    assert.equal(s.h.host.peekComments({ kind: "pr", ...s.pr.ref }).length, 1, "one notice");
  });

  it("route: a conflict asks the loop governor with the tip of the base branch", async () => {
    const s = scene();
    s.h.host.setMergeability(s.pr.ref, {
      conflicts: "conflicting",
      hostVerdict: "blocked",
    });
    const asked: LoopQuestion[] = [];
    s.h.governor = (question) => {
      asked.push(question);
      return {
        action: "stop",
        reason: "limit-update-max-rounds-per-pr",
        detail: "Limit reached.",
      };
    };
    const { queued } = await s.run();
    assert.deepEqual(kinds(queued), ["run.notice"]);
    const tip = await s.h.host.repo.branchHead(s.pr.ref.repo, s.pr.baseBranch);
    assert.ok(tip !== null);
    assert.deepEqual(asked, [
      {
        threadKey: s.key,
        headSha: s.pr.headSha,
        step: "update",
        planning: true,
        baseSha: tip,
        conflict: true,
      },
    ]);
  });

  describe("a merge that needs an up-to-date branch", () => {
    const upToDate = (h: StageHarness): void => {
      h.mergeConfig = { ...h.mergeConfig, sync: { ...h.mergeConfig.sync, requireUpToDate: true } };
    };
    const looks = (s: Scene): unknown[] =>
      s.h.host.calls.flatMap(({ op, args }) =>
        op === "prs.behindBase" ? [(args[0] as PullRequest).headSha] : [],
      );

    it("passes when the code host, asked about the judged head, says that nothing is missing", async () => {
      for (const strategy of ["squash", "fast-forward"] as const) {
        const s = scene((h) => {
          if (strategy === "squash") upToDate(h);
          h.mergeConfig = { ...h.mergeConfig, strategy };
        });
        assert.equal((await s.run()).job.outcome?.reason, "gate-pass", strategy);
        assert.deepEqual(looks(s), [s.pr.headSha]);
      }
    });

    it("asks for the update of a branch that is behind although the host names another reason", async () => {
      const s = scene(upToDate);
      s.h.host.setMergeability(s.pr.ref, {
        conflicts: "none",
        hostVerdict: "blocked",
        blockedReasons: ["protection"],
      });
      s.h.host.setBehindBase(s.pr.ref, true);
      const asked: LoopQuestion[] = [];
      s.h.governor = (question) => {
        asked.push(question);
        return { action: "stop", reason: "limit-update-max-rounds-per-pr", detail: "Limit." };
      };
      await s.run();
      assert.deepEqual(
        asked.map(({ step, conflict }) => [step, conflict ?? false]),
        [["update", false]],
      );
    });

    it("is updated by the next step, which sees what the gate saw", async () => {
      const s = scene(upToDate);
      s.h.host.setMergeability(s.pr.ref, { conflicts: "none", hostVerdict: "blocked" });
      s.h.host.setBehindBase(s.pr.ref, true);
      const { sync } = s.h.agent;
      sync.onPushed = (head) => {
        s.h.host.pushHead(s.pr.ref, head);
      };
      const [update, ...others] = (await s.run()).queued;
      assert.deepEqual([update?.kind, others], ["run.update-branch", []]);
      assert.ok(update);
      const { job } = await s.h.run(again(update, s.key));
      assert.equal(job.outcome?.reason, "branch-updated");
      assert.deepEqual(sync.calls, [`acquire:${s.pr.headSha}`, "mergeBase", "push:send"]);
      assert.deepEqual(looks(s), [s.pr.headSha, s.pr.headSha]);
    });

    it("waits when the code host does not say", async () => {
      const s = scene(upToDate);
      s.h.host.fail("prs.behindBase", "forbidden");
      const { job } = await s.run();
      assert.notEqual(job.outcome?.reason, "gate-pass");
      assert.equal((await s.h.waits.list(s.key))[0]?.reason, "base-drift-unknown");
    });

    it("asks for no update where the base has a merge queue, also before the pull request is in it", async () => {
      for (const said of [undefined, true]) {
        const s = scene((h) => {
          upToDate(h);
          h.mergeConfig = { ...h.mergeConfig, mode: "queue" };
        });
        s.h.host.enableMergeQueue(s.pr.ref.repo, s.pr.baseBranch);
        s.h.host.setBehindBase(s.pr.ref, true);
        if (said === true) {
          const behind = { conflicts: "none", behindBase: true, hostVerdict: "blocked" } as const;
          s.h.host.setMergeability(s.pr.ref, behind);
        }
        const { job, queued } = await s.run();
        assert.equal(job.outcome?.reason, "gate-pass");
        assert.deepEqual([kinds(queued), looks(s)], [["run.merge"], []]);
        const [merge] = queued;
        assert.ok(merge);
        const done = await s.h.run(again(merge, s.key));
        assert.deepEqual(
          kinds(done.queued).filter((kind) => kind === "run.update-branch"),
          [],
        );
        assert.equal(s.h.host.writes().filter(({ op }) => op === "mergeQueue.enqueue").length, 1);
      }
    });

    it("waits, and updates nothing, while it is not known whether the base has a queue", async () => {
      const s = scene(upToDate);
      s.h.host.setMergeability(s.pr.ref, { conflicts: "none", behindBase: true });
      s.h.host.fail("mergeQueue.enabledFor", "forbidden");
      assert.deepEqual(kinds((await s.run()).queued).includes("run.update-branch"), false);
      assert.equal((await s.h.waits.list(s.key))[0]?.reason, "base-drift-unknown");
    });

    it("costs no request when nobody needs it, or the answer is there", async () => {
      const free = scene();
      free.h.host.setBehindBase(free.pr.ref, true);
      assert.equal((await free.run()).job.outcome?.reason, "gate-pass");
      const said = scene(upToDate);
      said.h.host.setMergeability(said.pr.ref, { conflicts: "none", behindBase: false });
      assert.equal((await said.run()).job.outcome?.reason, "gate-pass");
      assert.deepEqual([...looks(free), ...looks(said)], []);
    });
  });

  it("route: a required stage that is switched off is a notice, never a loop", async () => {
    const s = scene((h) => {
      h.gateConfig = { ...h.gateConfig, internalReview: "required" };
    });
    const { queued } = await s.run();
    assert.deepEqual(kinds(queued), ["run.notice"]);
    assert.equal(queued[0]?.payload["reason"], "required-stage-off");
  });

  it("park: registers a wait with an expiry and a follow-up; the expiry never moves; past it exactly one notice", async () => {
    const s = scene((h) => (h.world.checks = "pending"));
    const start = s.h.clock.now().getTime();
    const first = await s.run();
    assert.deepEqual(first.queued, []);
    const [wait] = await s.h.waits.list(s.key);
    assert.equal(wait?.reason, "checks-pending");
    assert.equal(wait.expiresAt?.getTime(), start + 30 * MINUTE);
    assert.equal(wait.followUp?.kind, "run.merge");
    assert.ok(wait.resumeOn.includes("checks"));

    s.h.clock.advance(10 * MINUTE);
    await s.run();
    const [again] = await s.h.waits.list(s.key);
    assert.equal(again?.expiresAt?.getTime(), start + 30 * MINUTE, "re-evaluating must not extend");

    s.h.clock.advance(20 * MINUTE);
    const late = await s.run();
    assert.equal(notices(late.queued).length, 1);
    assert.equal(notices(late.queued)[0]?.payload["reason"], "checks-pending-expired");
    assert.deepEqual(await s.h.waits.list(s.key), []);
    const repeat = await s.run();
    assert.equal(notices(repeat.queued).length, 1, "one notice per (reason, head)");
  });

  it("park: without webhooks a wait for checks looks again sooner, and passes once they are green", async () => {
    const s = scene((h) => (h.world.checks = "pending"), withExecutor);
    assert.ok(s.h.settings !== null);
    s.h.settings = { ...s.h.settings, checksLookMs: 5 * MINUTE };
    const start = s.h.clock.now().getTime();
    for (const minutes of [5, 10]) {
      await s.run();
      const [wait] = await s.h.waits.list(s.key);
      assert.equal(wait?.reason, "checks-pending");
      assert.equal(wait.expiresAt?.getTime(), start + minutes * MINUTE);
      assert.equal(wait.followUp?.kind, "run.merge");
      s.h.clock.advance(5 * MINUTE);
      await s.h.waits.clear(s.key);
    }
    s.h.world.checks = "green";
    assert.equal((await s.run()).job.outcome?.reason, "gate-pass");
  });

  it("wait: a failed read is looked at again soon, bounded from the first evaluation, then one notice", async () => {
    const s = scene((h) => (h.world.secrets = "unreadable"));
    const start = s.h.clock.now().getTime();
    const first = await s.run();
    const [wait] = await s.h.waits.list(s.key);
    assert.equal(wait?.expiresAt?.getTime(), start + 60 * MINUTE);
    assert.deepEqual(kinds(first.queued), ["run.merge"]);
    assert.equal(first.queued[0]?.availableAt.getTime(), start + 5 * MINUTE);

    s.h.clock.advance(45 * MINUTE);
    await s.run();
    const [again] = await s.h.waits.list(s.key);
    assert.equal(again?.expiresAt?.getTime(), start + 60 * MINUTE, "the wait does not slide");

    s.h.clock.advance(15 * MINUTE);
    const late = await s.run();
    assert.equal(notices(late.queued).length, 1);
    assert.equal(notices(late.queued)[0]?.payload["reason"], "secrets-clean-unreadable-expired");
    assert.deepEqual(await s.h.waits.list(s.key), [], "a stop leaves no wait behind");
    await s.run();
    const all = await s.h.store.list({ states: ["queued"], kinds: ["run.notice"] });
    assert.equal(all.length, 1);
  });

  describe("approvals the code host requires and the head does not have", () => {
    const DAY = 24 * 60 * MINUTE;
    const needs = (pusher: Actor) => (h: StageHarness) => {
      const terms = { approvals: 1, extraForBotAuthor: false, codeOwners: false };
      const source = {
        ...{ rules: [], mayBypass: false, confirmable: true },
        terms: { ...terms, methods: null, queue: false, signed: false },
      };
      const lastPusher = { ok: true, value: pusher } as const;
      h.world.hostRules = {
        state: "read",
        sources: [source],
        hidden: null,
        lastPusher,
        unsigned: null,
      };
    };
    /** Runs the notice jobs that wait, as the worker would. Returns how many comments stand then. */
    const post = async (s: Scene): Promise<number> => {
      const jobs = await s.h.store.list({ states: ["queued"], kinds: ["run.notice"] });
      await s.h.store.supersedeQueued(s.key, "test", ["run.notice"]);
      for (const job of jobs) await s.h.run(s.h.jobFor("run.notice", s.pr.ref, { ...job.payload }));
      return s.h.host.callsTo("comments.post").length;
    };

    it("after Hail's own push: one notice at that head, the wait stays, and its end tells nothing more", async () => {
      const s = scene(needs(BOT));
      const start = s.h.clock.now().getTime();
      const first = await s.run();
      assert.deepEqual(
        notices(first.queued).map((job) => job.payload["reason"]),
        ["approvals-missing"],
      );
      const [wait] = await s.h.waits.list(s.key);
      assert.equal(wait?.reason, "approvals-missing");
      assert.equal(wait.expiresAt?.getTime(), start + PARK_LOOK_MS, "looks again by itself");
      assert.ok(wait.resumeOn.includes("review"), "an approval wakes the gate");
      assert.equal(await post(s), 1);

      s.h.clock.advance(14 * DAY - 1);
      const almost = await s.run();
      assert.equal(almost.job.outcome?.reason, "approvals-missing", "the limit does not move");
      assert.deepEqual(notices(almost.queued), []);
      s.h.clock.advance(1);
      const late = await s.run();
      assert.equal(late.job.outcome?.reason, "approvals-missing-expired");
      assert.deepEqual(notices(late.queued), []);
      assert.deepEqual(await s.h.waits.list(s.key), []);
      assert.equal(await post(s), 1);
    });

    it("not while a rate limit hides who opted in: no merge and no notice until it is known", async () => {
      const s = scene(needs(BOT));
      s.h.host.fail("editHistory.labelAppliedBy", "rate_limited", { times: 1 });
      const limited = await s.run();
      assert.deepEqual([limited.result, limited.job.outcome], ["requeued", null]);
      assert.deepEqual(notices(limited.queued), []);
      assert.deepEqual(s.h.host.writes(), []);
      s.h.clock.advance(60_000);
      assert.deepEqual(
        notices((await s.run()).queued).map((job) => job.payload["reason"]),
        ["approvals-missing"],
      );
    });

    it("tries again when the code host fails for a moment while it says who opted in", async () => {
      const s = scene();
      s.h.host.fail("editHistory.labelAppliedBy", "transient", { times: 1 });
      const { result, job } = await s.run();
      assert.deepEqual([result, job.state, job.outcome], ["retry", "queued", null]);
      assert.deepEqual(s.h.host.writes(), []);
    });

    it("after a person's push: quiet, and one notice when the wait ends", async () => {
      const s = scene(needs({ login: "alice", id: "u-alice", isBot: false }));
      assert.deepEqual(notices((await s.run()).queued), []);
      s.h.clock.advance(14 * DAY);
      const late = await s.run();
      assert.deepEqual(
        notices(late.queued).map((job) => job.payload["reason"]),
        ["approvals-missing-expired"],
      );
    });

    it("a push the code host does not list is waited for, and the wait ends in one notice", async () => {
      const s = scene((h) => {
        needs(BOT)(h);
        const rules = h.world.hostRules;
        assert.equal(rules.state, "read");
        const sources = rules.sources.map((source) => ({ ...source, mayBypass: null }));
        h.world.hostRules = { ...rules, sources, lastPusher: { ok: true, value: null } };
      });
      const author = { login: "bob", id: "u-bob", isBot: false };
      s.h.host.addReview(s.pr.ref, { author, state: "approved", commit: s.pr.headSha });
      assert.deepEqual(notices((await s.run()).queued), []);
      assert.equal((await s.h.waits.list(s.key))[0]?.reason, "last-pusher-unknown");
      s.h.clock.advance(60 * MINUTE);
      assert.deepEqual(
        notices((await s.run()).queued).map((job) => job.payload["reason"]),
        ["last-pusher-unknown-expired"],
      );
    });

    it("never starts a review or a fix, and a new head is told again", async () => {
      const s = scene(needs(BOT));
      assert.deepEqual(kinds((await s.run()).queued), ["run.notice"]);
      await post(s);
      s.h.host.pushHead(s.pr.ref);
      const pr = await s.h.host.prs.get(s.pr.ref);
      await s.h.store.supersedeQueued(s.key, "test", ["run.merge"]);
      const next = await s.h.run(s.h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }));
      assert.deepEqual(kinds(next.queued), ["run.notice"]);
      assert.equal(next.queued[0]?.payload["headSha"], pr.headSha);
    });
  });

  it("wait: a new head starts its own wait", async () => {
    const s = scene((h) => (h.world.secrets = "unreadable"));
    await s.run();
    s.h.clock.advance(50 * MINUTE);
    s.h.host.pushHead(s.pr.ref);
    await s.run();
    const waits = await s.h.waits.list(s.key);
    const newest = waits.at(-1);
    assert.equal(newest?.expiresAt?.getTime(), s.h.clock.now().getTime() + 60 * MINUTE);
  });

  it("retry: a transient condition re-queues the job with backoff and says nothing", async () => {
    const s = scene((h) => (h.world.checksHead = "f".repeat(40)));
    const { result, queued } = await s.run();
    assert.equal(result, "retry");
    assert.deepEqual(kinds(queued), ["run.merge"]);
  });

  it("wait: a rate limit re-queues past the reset without a notice or a wait", async () => {
    const s = scene();
    const reset = new Date(s.h.clock.now().getTime() + 7 * MINUTE);
    s.h.host.rateLimit("threads.list", reset);
    const { result, queued } = await s.run();
    assert.equal(result, "requeued");
    assert.equal(queued[0]?.availableAt.getTime(), reset.getTime());
    assert.deepEqual(notices(queued), []);
    assert.deepEqual(await s.h.waits.list(s.key), []);
  });

  it("refuse: a hold marker in the description counts, whoever wrote it", async () => {
    const s = scene();
    s.h.host.editPr(s.pr.ref, { body: '<!-- bot:hold-merge reason="later" -->' });
    const { queued } = await s.run();
    assert.equal(notices(queued)[0]?.payload["reason"], "hold");
  });

  it("refuse: the plain configured tag on a line of the description never merges", async () => {
    for (const [tag, body] of [
      ["bot:hold-merge", "Adds a widget.\n\nbot:hold-merge"],
      ["loop:wait", "Adds a widget.\n\nbot:hold-merge"],
      ["loop:wait", "Adds a widget.\r\n\r\n* LOOP:WAIT \r\n"],
      ["bot:hold-merge", "Adds a widget.\n\n**bot:hold-merge**: waiting for the release"],
    ] as const) {
      const s = scene();
      assert.ok(s.h.settings !== null);
      s.h.settings = { ...s.h.settings, holdMarkers: holdWords(tag, true) };
      s.h.host.editPr(s.pr.ref, { body }, { login: "mallory", id: "u-mallory" });
      const { queued } = await s.run();
      assert.deepEqual(kinds(queued), ["run.notice"]);
      const [notice] = notices(queued);
      assert.equal(notice?.payload["reason"], "hold");
      assert.match(JSON.stringify(notice?.payload), new RegExp(`with \`${tag}\`.* on line 3`, "u"));
    }
  });

  it("refuse: a hold in the hold store is exactly one notice, and an unreadable store is not a pass", async () => {
    const s = scene();
    await s.h.holds.place(s.key, "h1", "release freeze", { id: "u-mona", login: "mona" });
    const { queued } = await s.run();
    assert.deepEqual(kinds(queued), ["run.notice"]);
    assert.equal(queued[0]?.payload["reason"], "hold");
    assert.equal(queued[0]?.payload["headSha"], s.pr.headSha);
    await s.run();
    assert.equal((await s.h.store.list({ states: ["queued"] })).length, 1);

    const t = scene();
    t.h.holds.failReads = true;
    const closed = await t.run();
    assert.notEqual(closed.job.outcome?.reason, "gate-pass");
    assert.deepEqual(
      closed.queued.filter((j) => j.payload["execute"] === true),
      [],
    );
  });

  /** A pull request with a resolved thread that the bot answered with a fix in an earlier commit. */
  const answered = (
    over: { readonly commit?: string; readonly test?: number } = {},
    reviewed = false,
  ) => {
    const s = scene(reviewed ? internalRequired : undefined);
    const commit = "c".repeat(40);
    const thread = s.h.host.addThread(s.pr.ref, {
      resolved: true,
      replies: [
        { author: BOT, body: `Fixed in ${commit}.\nTest: test/a.test.ts`, published: true },
      ],
    });
    const record = (head: string, id = thread.id): Promise<unknown> =>
      s.h.effects.record(s.key, "fix-verified", `${id}:${commit}`, {
        ...{ commit, test: "test/a.test.ts", head, ...over },
      });
    const reason = async () => {
      if (reviewed) {
        await s.h.verdicts.record({
          ...{ threadKey: s.key, headSha: s.pr.headSha, source: "internal" },
          ...{ verdict: "pass", cycle: 1, detail: ON_MAIN },
        });
      }
      const { job, queued } = await s.run();
      return notices(queued)[0]?.payload["reason"] ?? job.outcome?.reason;
    };
    return { s, commit, record, reason, checkouts: s.h.agent.checkouts };
  };

  it("refuse: the bot's thread reply counts only as a fix verified for that thread", async () => {
    const plain = answered();
    assert.equal(await plain.reason(), "threads-unanswered");

    const other = answered();
    await other.record(other.s.pr.headSha, "another-thread");
    assert.equal(await other.reason(), "threads-unanswered");

    const broken = answered({ test: 7 });
    await broken.record(broken.s.pr.headSha);
    assert.equal(await broken.reason(), "threads-unanswered", "a record nobody can read");

    const good = answered();
    await good.record(good.s.pr.headSha);
    assert.equal(await good.reason(), "gate-pass");
    assert.equal(good.checkouts.acquired.length, 0, "measured at this head, nothing to look up");
  });

  it("a verified fix holds at a later head only while that head is reviewed and contains the commit", async () => {
    const kept = answered({}, true);
    await kept.record("d".repeat(40));
    kept.checkouts.history = [kept.commit];
    assert.equal(await kept.reason(), "gate-pass");
    assert.ok(kept.checkouts.acquired.every(({ headSha }) => headSha === kept.s.pr.headSha));
    assert.equal(kept.checkouts.released, kept.checkouts.acquired.length);

    const unreviewed = answered();
    await unreviewed.record("d".repeat(40));
    unreviewed.checkouts.history = [unreviewed.commit];
    assert.equal(await unreviewed.reason(), "threads-unanswered", "a later commit may undo it");
    assert.equal(unreviewed.checkouts.acquired.length, 0, "so there is nothing to look up");

    const gone = answered({}, true);
    await gone.record("d".repeat(40));
    assert.equal(await gone.reason(), "threads-unanswered");

    const blind = answered({}, true);
    await blind.record("d".repeat(40));
    blind.checkouts.failWith = new Error("no workspace on this worker");
    assert.equal(await blind.reason(), "threads-unanswered", "not looked up is not verified");
  });

  it("refuse: the bot's decline counts only by Hail's record, whatever the reply says now", async () => {
    const s = scene();
    const thread = s.h.host.addThread(s.pr.ref, {
      resolved: true,
      replies: [{ author: BOT, body: "Declined. Spec: caching is opt-in", published: true }],
    });
    const { queued } = await s.run();
    assert.equal(notices(queued)[0]?.payload["reason"], "threads-unanswered");
    const reply = thread.replies[0]?.id ?? "";
    const record = (of: string, detail = { head: s.pr.headSha }): Promise<unknown> =>
      s.h.effects.record(s.key, THREAD_SETTLED_EFFECT, of, detail);
    await record(`another-thread:${reply}`);
    await record(`${thread.id}:another-reply`);
    await record(thread.id);
    assert.notEqual((await s.run()).job.outcome?.reason, "gate-pass");
    await record(`${thread.id}:${reply}`);
    assert.equal((await s.run()).job.outcome?.reason, "gate-pass");
  });

  describe("a trusted person's comment after Hail's answer", () => {
    const later = (over: Pick<ReviewThread, "resolvedBy"> = {}, author = MONA) => {
      const s = scene();
      const said = { author: BOT, body: "Declined. Spec: caching is opt-in", published: true };
      const thread = s.h.host.addThread(s.pr.ref, {
        ...{ author: BOT, resolved: true, resolvedBy: BOT },
        replies: [said, { author, body: "Thanks!", published: true }],
        ...over,
      });
      const [answer, comment] = thread.replies.map(({ id = "" }) => id);
      const settled = `${thread.id}:${answer ?? ""}`;
      const run = async () => {
        await s.h.effects.record(s.key, THREAD_SETTLED_EFFECT, settled, { head: s.pr.headSha });
        const { job, queued } = await s.run();
        return { reason: job.outcome?.reason, notices: notices(queued), kinds: kinds(queued) };
      };
      const opened = () =>
        s.h.host.writes().filter((write) => write.op === "threads.setResolved").length;
      return { s, thread, comment, run, opened };
    };

    it("opens the thread that Hail resolved, once, says what to do, and starts no fixer", async () => {
      const { s, thread, comment, run, opened } = later();
      const first = await run();
      assert.equal(first.reason, "threads-unresolved");
      assert.deepEqual(first.kinds, ["run.notice"]);
      const text = JSON.stringify(first.notices[0]?.payload);
      assert.match(text, /Resolve the thread to accept Hail's answer/u);
      assert.match(text, /the next fix round answers the comment/u);
      assert.match(text, /Only a maintainer named in Hail's configuration can settle it/u);
      assert.equal(s.h.host.peekThreads(s.pr.ref)[0]?.resolved, false);
      const key = `${thread.id}:${comment ?? ""}`;
      assert.ok(await s.h.effects.has(s.key, THREAD_REOPEN_EFFECT, key));
      const second = await run();
      assert.equal(second.reason, first.reason);
      assert.equal(
        second.notices[0]?.dedupeKey,
        first.notices[0]?.dedupeKey,
        "one notice for this head",
      );
      assert.equal(opened(), 1);
      // The person accepts Hail's answer.
      s.h.host.changeThread(s.pr.ref, thread.id, { resolved: true, resolvedBy: MONA });
      assert.equal((await run()).reason, "gate-pass");
      assert.equal(opened(), 1);
    });

    it("never opens a thread that a person resolved, or that nobody knows Hail resolved", async () => {
      const accepted = later({ resolvedBy: MONA });
      assert.equal((await accepted.run()).reason, "gate-pass");
      const author = later({ resolvedBy: { login: "eve", id: "u-eve" } });
      const blocked = await author.run();
      assert.equal(blocked.reason, "threads-unresolved");
      assert.match(JSON.stringify(blocked.notices[0]?.payload), /opens it and resolves it again/u);
      const unnamed = later({ resolvedBy: null });
      assert.equal((await unnamed.run()).reason, "threads-unresolved");
      for (const { opened } of [accepted, author, unnamed]) assert.equal(opened(), 0);
      const { s, thread, run, opened } = unnamed;
      const after = `${thread.id}:${thread.replies[0]?.id ?? ""}`;
      await s.h.effects.record(s.key, THREAD_RESOLVE_EFFECT, after, {});
      await run();
      assert.equal(opened(), 1, "Hail has it on record that it resolved this one");
    });

    it("leaves a stranger's comment alone, and sends nothing in shadow mode", async () => {
      const stranger = later({}, { login: "eve", id: "u-eve" });
      assert.equal((await stranger.run()).reason, "gate-pass");
      assert.equal(stranger.opened(), 0);
      const shadow = later();
      shadow.s.h.mode = "shadow";
      await shadow.run();
      assert.equal(shadow.opened(), 0);
    });

    it("holds the merge also when the code host refuses to open the thread", async () => {
      const { s, run } = later();
      s.h.host.fail("threads.setResolved", "forbidden");
      assert.equal((await run()).reason, "threads-unresolved");
    });
  });

  it("a comment after Hail's answer holds the merge when its author can write here, or nobody can tell", async () => {
    const eve: Actor = { login: "eve", id: "u-eve" };
    const s = scene();
    const thread = s.h.host.addThread(s.pr.ref, {
      ...{ author: BOT, resolved: true, resolvedBy: BOT },
      replies: [
        { author: BOT, body: "Declined. Spec: caching is opt-in", published: true },
        { author: eve, body: "No, wrong.", published: true },
      ],
    });
    const settled = `${thread.id}:${thread.replies[0]?.id ?? ""}`;
    await s.h.effects.record(s.key, THREAD_SETTLED_EFFECT, settled, { head: s.pr.headSha });
    const reason = async () => (await s.run()).job.outcome?.reason;
    assert.equal(await reason(), "gate-pass", "a stranger");
    s.h.permissions.failTransiently();
    const { job, queued } = await s.run();
    assert.notEqual(job.state, "done", "read again");
    assert.deepEqual(notices(queued), []);
    s.h.permissions.failWith = null;
    s.h.permissions.setPermission("u-eve", "write");
    assert.equal(await reason(), "threads-unresolved");
    s.h.permissions.failWith = new HostError("forbidden", "no access", 403);
    assert.equal(await reason(), "threads-unresolved", "a failure that stays");
    s.h.permissions.failWith = null;
    const [said, comment] = thread.replies;
    assert.ok(said !== undefined && comment !== undefined);
    const nameless = { author: eve, body: comment.body, published: true };
    const again = { resolved: true, resolvedBy: BOT, replies: [said, nameless] };
    s.h.host.changeThread(s.pr.ref, thread.id, again);
    assert.equal(await reason(), "threads-unresolved", "a comment without an id");
  });

  it("a comment after Hail's answer without an author holds the merge, unless a stranger is on record for it", async () => {
    for (const seen of [false, true]) {
      const s = scene();
      const said = { author: BOT, body: "Declined. Spec: caching is opt-in", published: true };
      const eve: Actor = { login: "eve", id: "u-eve" };
      const thread = s.h.host.addThread(s.pr.ref, {
        ...{ author: BOT, resolved: true, resolvedBy: BOT },
        replies: [said, { author: seen ? eve : null, body: "No, wrong.", published: true }],
      });
      const [answer, comment] = thread.replies;
      assert.ok(answer !== undefined && comment !== undefined);
      const settled = `${thread.id}:${answer.id ?? ""}`;
      await s.h.effects.record(s.key, THREAD_SETTLED_EFFECT, settled, { head: s.pr.headSha });
      if (seen) {
        assert.equal((await s.run()).job.outcome?.reason, "gate-pass");
        const replies = [answer, { ...comment, author: null }];
        s.h.host.changeThread(s.pr.ref, thread.id, { replies });
        assert.equal((await s.run()).job.outcome?.reason, "gate-pass");
        continue;
      }
      const { job, queued } = await s.run();
      assert.equal(job.outcome?.reason, "threads-unresolved");
      assert.match(JSON.stringify(notices(queued)), /author of this comment no longer exists/u);
      s.h.host.changeThread(s.pr.ref, thread.id, { resolved: true, resolvedBy: MONA });
      assert.equal((await s.run()).job.outcome?.reason, "gate-pass");
    }
  });

  it("retry: a fix record that cannot be read now is read again, never taken for unverified", async () => {
    const { s, record, checkouts } = answered({}, true);
    await record("d".repeat(40));
    checkouts.failWith = new TransientError("the code host is busy");
    const { job, queued } = await s.run();
    assert.equal(job.state, "queued", "the job itself is retried");
    assert.deepEqual(notices(queued), []);
  });

  it("skip: without consent nothing is queued and nothing is said", async () => {
    const s = scene();
    s.h.host.editPr(s.pr.ref, { labels: [] });
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.kind, "ignored");
    assert.deepEqual(queued, []);
    assert.deepEqual(s.h.host.writes(), []);
  });

  const scansOf = (s: Scene) =>
    s.h.log.events.filter((entry) => entry.name === "gate.scan").map((entry) => entry.fields);

  it("scans: a scan that is off passes, and the record says not-scanned, never clean", async () => {
    const s = scene((h) => (h.world.vulnerabilities = "not-scanned"));
    const { job } = await s.run();
    assert.equal(job.outcome?.reason, "gate-pass");
    assert.deepEqual(
      scansOf(s).map((fields) => [fields["head"], fields["scan"], fields["outcome"]]),
      [
        [s.pr.headSha, "secrets", "clean"],
        [s.pr.headSha, "vulnerabilities", "not-scanned"],
      ],
    );
  });

  it("evaluates predicates supplied through the composition seam like its own", async () => {
    const extra: AnyPredicate = {
      id: "rules:conventional-title",
      inputs: ["pr"],
      onUnreadable: "refuse",
      onFail: "refuse",
      check: () => ({
        predicate: "rules:conventional-title",
        reason: "title-not-conventional",
        message: "The title is not a Conventional Commit title.",
        stop: "refuse",
      }),
    };
    const s = scene((h) => (h.predicates = [...UNIVERSAL_PREDICATES, extra]));
    const { queued } = await s.run();
    assert.equal(notices(queued)[0]?.payload["reason"], "title-not-conventional");
  });

  it("builds the gate for each decision from rule facts read for that head; an unwired reader is unreadable", async () => {
    const s = scene();
    s.h.host.setFiles(s.pr.ref, [{ path: "src/widget.ts", status: "modified" }]);
    await s.run();
    const head = s.h.host.pushHead(s.pr.ref);
    await s.run();
    assert.equal(s.h.ruleFacts.length, 2, "rebuilt for every evaluation");
    const [first, second] = s.h.ruleFacts;
    assert.equal(first?.head, s.pr.headSha);
    assert.equal(second?.head, head);
    assert.ok(first.files.ok);
    assert.deepEqual(
      first.files.value.map((file) => file.path),
      ["src/widget.ts"],
    );
    assert.equal(first.commits.ok, false, "no commit reader is wired: unreadable, not empty");
    assert.equal(first.waivers.ok, false, "no waiver reader is wired: nothing counts as waived");
  });

  it("posts an advisory once per (reason, head), never blocks on it, and holds it back in shadow mode", async () => {
    const s = scene();
    s.h.advisories = (rules) => [
      {
        reason: "rule-tests-with-source",
        head: rules.head,
        what: "Source files changed without a test.",
        why: "This repository asks for a test with every source change.",
        actions: ["Add a test, or say why none is needed."],
      },
    ];
    const posted = (): number =>
      s.h.host
        .peekComments({ kind: "pr", ...s.pr.ref })
        .filter((c) => c.body.includes("Source files changed without a test.")).length;
    const first = await s.run();
    assert.equal(first.job.outcome?.reason, "gate-pass", "an advisory never blocks");
    assert.equal(posted(), 1);
    await s.run();
    assert.equal(posted(), 1, "once per head");
    s.h.host.pushHead(s.pr.ref);
    await s.run();
    assert.equal(posted(), 2, "a new head is told again");

    const shadow = scene((h) => (h.mode = "shadow"));
    shadow.h.advisories = s.h.advisories;
    await shadow.run();
    assert.deepEqual(shadow.h.host.writes(), []);
    assert.ok(shadow.h.events().includes("effect.would"));
  });

  it("applies the repository's notice templates to a stop notice", async () => {
    const s = scene((h) => (h.world.secrets = "blocked"));
    s.h.template = (notice) => ({ ...notice, why: "Templated wording." });
    const { queued } = await s.run();
    const detail = notices(queued)[0]?.payload["detail"];
    assert.ok(typeof detail === "string" && detail.startsWith("Templated wording."));
  });

  it("in shadow mode decides as usual and still writes nothing to the code host", async () => {
    const s = scene((h) => (h.mode = "shadow"), withExecutor);
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.reason, "gate-pass");
    assert.equal(queued[0]?.payload["execute"], true);
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("bounds a wait by the head's age when that is earlier, and never moves it", async () => {
    const s = scene();
    const start = s.h.clock.now().getTime();
    await s.run();
    s.h.clock.advance(20 * MINUTE);
    s.h.world.checks = "pending";
    await s.run();
    const [wait] = await s.h.waits.list(s.key);
    assert.equal(
      wait?.expiresAt?.getTime(),
      start + 30 * MINUTE,
      "counted from the first sighting",
    );
    s.h.clock.advance(5 * MINUTE);
    await s.run();
    const [again] = await s.h.waits.list(s.key);
    assert.equal(again?.expiresAt?.getTime(), start + 30 * MINUTE);
  });

  it("moves through the same states in shadow as live, and starts its waits afresh once live", async () => {
    const run = async (h: StageHarness): Promise<void> => {
      h.world.secrets = "unreadable";
      const pr = h.addOptedInPr();
      for (const minutes of [0, 45, 15]) {
        h.clock.advance(minutes * MINUTE);
        await h.store.supersedeQueued(h.threadKey(pr.ref), "test", ["run.merge"]);
        await h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }));
      }
    };
    const stages = { internal: "off", external: "off" } as const;
    const live = createStageHarness({ stages });
    const shadow = createStageHarness({ stages });
    shadow.mode = "shadow";
    await run(live);
    await run(shadow);
    assert.deepEqual(await storeState(shadow), await storeState(live));
    assert.deepEqual(shadow.host.writes(), []);

    const s = scene((h) => {
      h.mode = "shadow";
      h.world.secrets = "unreadable";
    });
    await s.run();
    s.h.clock.advance(300 * MINUTE);
    s.h.mode = "live";
    const { queued } = await s.run();
    assert.deepEqual(notices(queued), [], "time spent in shadow is not held against the wait");
  });

  it("enforces the optional rules catalogue when composition puts it last in the gate", async () => {
    const rules = {
      "conventional-title": "required",
      "linked-issue": "advisory",
    } as const;
    const s = scene();
    s.h.composeRules = (facts) => {
      const built = toRulePredicates(rules, {
        ...facts,
        bots: { ids: [BOT.id ?? ""], logins: [BOT.login] },
      } as RuleFacts);
      const invariantIds = UNIVERSAL_PREDICATES.map((predicate) => predicate.id);
      return {
        predicates: composeGate(
          [...UNIVERSAL_PREDICATES, ...built.required, ...built.advisory],
          [],
          { invariantIds },
        ),
        advisories: (snapshot) => ruleAdvisories(built.advisory, snapshot),
        notice: (notice) => applyNoticeTemplates(notice, [ruleNoticePolicy()]),
      };
    };
    s.h.host.editPr(s.pr.ref, { title: "misc stuff" });
    const blocked = await s.run();
    const [notice] = notices(blocked.queued);
    assert.equal(notice?.payload["reason"], "rule-conventional-title");
    assert.ok(
      s.h.host
        .peekComments({ kind: "pr", ...s.pr.ref })
        .some((comment) => comment.body.includes("reason=rule-linked-issue")),
      "the advisory rule is posted and does not block",
    );
    s.h.host.editPr(s.pr.ref, { title: "feat(widgets): add a widget" });
    assert.equal((await s.run()).job.outcome?.reason, "gate-pass");
  });
});
