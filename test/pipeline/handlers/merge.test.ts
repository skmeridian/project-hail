import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import type { Job, Lease } from "../../../src/core/types.js";
import { RateLimited } from "../../../src/forge/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import { DEFAULT_RETRY_POLICY } from "../../../src/core/retry.js";
import { MemoryRetryBudget } from "../../fakes/memoryRetryBudget.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { finishedAt } from "../../../src/pipeline/handlers/finished.js";
import { isDone } from "../../../src/pipeline/handlers/effect.js";
import type { GateDeps } from "../../../src/pipeline/handlers/gateFacts.js";
import { READY_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { BRANCH_DELETE_EFFECT } from "../../../src/pipeline/handlers/mergeAfter.js";
import { MERGE_EFFECT, QUEUE_FAILURE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import type { MergeConfig } from "../../../src/pipeline/merge/types.js";
import { composeGate } from "../../../src/policy/compose.js";
import { toRulePredicates } from "../../../src/policy/rules/index.js";
import type { RuleFacts } from "../../../src/policy/rules/index.js";
import type { MemoryEffectLedger } from "../../fakes/memoryEffectLedger.js";
import { MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { storeState } from "./parity.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const MINUTE = 60_000;
/** The claim of the next holder. */
const B: Lease = { jobId: "1", workerId: "host-b:1:g1", attempt: 1, token: "t" };

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  /** Runs the merge job of the pull request's first head. */
  merge(): Promise<RunReport>;
  sent(op: string): number;
  row(kind?: string, key?: string): ReturnType<MemoryEffectLedger["get"]>;
}

function scene(
  config: Partial<MergeConfig> = {},
  extra?: (h: StageHarness) => Partial<GateDeps>,
): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } }, extra);
  h.mergeConfig = { ...h.mergeConfig, ...config };
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  return {
    h,
    pr,
    key,
    merge: async () => {
      // The harness claims the oldest job of the kind: set aside what the last run queued for it.
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      return h.run(
        h.jobFor("run.merge", pr.ref, { headSha: pr.headSha, execute: true }, "execute"),
      );
    },
    sent: (op) => h.host.writes().filter((call) => call.op === op).length,
    row: (kind = MERGE_EFFECT, at = pr.headSha) => h.effects.get(key, kind, at),
  };
}

const notices = (queued: readonly Job[]): unknown[] =>
  queued.filter((job) => job.kind === "run.notice").map((job) => job.payload["reason"]);
const merges = (queued: readonly Job[]): Job[] => queued.filter((job) => job.kind === "run.merge");

/** Runs `change` right after the merge was reserved: the last moment before the final reads. */
function betweenPlanAndWrite(s: Scene, change: () => unknown): void {
  const reserve = s.h.effects.reserve.bind(s.h.effects);
  s.h.effects.reserve = async (threadKey, kind, key, head) => {
    const held = await reserve(threadKey, kind, key, head);
    if (kind === MERGE_EFFECT) await change();
    return held;
  };
}

/**
 * A scene in which `change` happens at the ownership read, the first read
 * after the last look at the pull request; consent and holds follow it.
 */
function atTheEnd(change: (s: Scene) => unknown, config: Partial<MergeConfig> = {}): Scene {
  let planned = false;
  const s: Scene = scene(config, (h) => ({
    mayAct: async () => {
      if (planned) await change(s);
      return { allowed: true, epoch: h.epoch };
    },
  }));
  betweenPlanAndWrite(s, () => (planned = true));
  return s;
}

/** A scene in which `change` happens after every read, as the request leaves. */
function asItLeaves(change: (s: Scene) => unknown, config: Partial<MergeConfig> = {}): Scene {
  const s = scene(config);
  const markLeaving = s.h.effects.markLeaving.bind(s.h.effects);
  let changed = false;
  s.h.effects.markLeaving = async (...args) => {
    const marked = await markLeaving(...args);
    // Once: a change that is a write itself comes by here again.
    if (!changed) {
      changed = true;
      await change(s);
    }
    return marked;
  };
  return s;
}

describe("run.merge handler: the merge executor", () => {
  for (const [what, onRelease] of [
    [
      "the changed files",
      (s: Scene) => s.h.host.setFiles(s.pr.ref, [{ path: "package.json", status: "modified" }]),
    ],
    ["the scans", (s: Scene) => (s.h.world.secrets = "blocked")],
  ] as const) {
    it(`goes back to the gate, which reads ${what} again, when the base changed since the plan`, async () => {
      const s = scene();
      s.h.world.baseBranches = ["release"];
      s.h.composeRules = (facts) => {
        const { required } = toRulePredicates({ "dependency-added-needs-approval": "required" }, {
          ...facts,
          bots: { ids: [], logins: [] },
        } as RuleFacts);
        const invariantIds = UNIVERSAL_PREDICATES.map(({ id }) => id);
        return {
          predicates: composeGate([...UNIVERSAL_PREDICATES, ...required], [], { invariantIds }),
          advisories: () => [],
          notice: (notice) => notice,
        };
      };
      s.h.host.setFiles(s.pr.ref, [{ path: "README.md", status: "modified" }]);
      betweenPlanAndWrite(s, () => {
        s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
        onRelease(s);
      });
      const { job, queued } = await s.merge();
      assert.equal(job.outcome?.reason, "base-changed");
      assert.equal(s.sent("prs.merge"), 0);
      assert.equal(merges(queued)[0]?.payload["execute"], undefined, "back to the gate");
      const gate = await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha }));
      assert.notEqual(gate.job.outcome?.reason, "gate-pass");
    });
  }

  it("is reached from a gate pass, merges once at the expected head and deletes the branch", async () => {
    const s = scene();
    const gate = await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha }));
    assert.equal(gate.job.outcome?.reason, "gate-pass");
    assert.equal(merges(gate.queued)[0]?.payload["execute"], true);
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merged");
    assert.deepEqual(queued, []);
    assert.equal(s.h.host.peekPr(s.pr.ref).state, "merged");
    const options = s.h.host.writes().find((call) => call.op === "prs.merge")?.args[1] as {
      expectedHead: string;
      commitTitle?: string;
    };
    assert.equal(options.expectedHead, s.pr.headSha);
    assert.ok(options.commitTitle);
    assert.ok(!options.commitTitle.includes(s.pr.title), "an untrusted title is not used");
    assert.equal(s.sent("repo.deleteBranch"), 1);
    assert.ok(s.h.metrics.includes("hail_merges_total{mode=direct,result=merged}"));
    assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
    assert.equal(s.sent("prs.merge"), 1, "a redelivered job merges nothing");
    assert.equal(s.sent("repo.deleteBranch"), 1);
  });

  it("goes back to the gate when the head moved, before or during the call", async () => {
    const before = scene();
    const next = before.h.host.pushHead(before.pr.ref);
    const early = await before.merge();
    assert.equal(early.job.outcome?.reason, "head-moved");
    assert.equal(merges(early.queued)[0]?.payload["headSha"], next);
    assert.equal(before.sent("prs.merge"), 0);

    const during = scene();
    betweenPlanAndWrite(during, () => during.h.host.pushHead(during.pr.ref));
    const late = await during.merge();
    assert.equal(late.job.outcome?.reason, "head-moved");
    assert.deepEqual(notices(late.queued), []);
    assert.equal(merges(late.queued).length, 1);
    assert.equal(during.h.host.peekPr(during.pr.ref).state, "open");
    assert.equal(await during.row(), null, "a proven refusal frees the effect");
  });

  it("settles an unknown outcome by reading, and never sends the merge again", async () => {
    const s = scene();
    s.h.host.fail("prs.merge", "transient", { times: 1 });
    const first = await s.merge();
    assert.equal(first.job.outcome?.reason, "merge-unconfirmed");
    assert.equal(merges(first.queued).length, 1);
    assert.equal((await s.row())?.state, "attempted");
    // The forge had taken the request after all.
    await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
    const sent = s.sent("prs.merge");
    const second = await s.merge();
    assert.equal(second.job.outcome?.reason, "merged");
    assert.equal(s.sent("prs.merge"), sent);
  });

  it("tells a person once when the outcome stays unknown, and still does not send again", async () => {
    const s = scene();
    s.h.host.fail("prs.merge", "transient", { times: 1 });
    await s.merge();
    await s.merge();
    const last = await s.merge();
    assert.deepEqual(notices(last.queued), ["merge-outcome-unknown"]);
    assert.deepEqual(merges(last.queued), []);
    const again = await s.merge();
    assert.equal(again.job.outcome?.reason, "merge-outcome-unknown");
    assert.equal(s.sent("prs.merge"), 1);
    assert.equal((await s.row())?.state, "attempted");
  });

  it("reports a merge at another commit and a definite refusal with one notice each", async () => {
    const other = scene();
    other.h.host.fail("prs.merge", "transient", { times: 1 });
    await other.merge();
    const head = other.h.host.pushHead(other.pr.ref);
    await other.h.host.prs.merge(other.pr.ref, { method: "squash", expectedHead: head });
    assert.deepEqual(notices((await other.merge()).queued), ["merged-other-head"]);

    const refused = scene();
    refused.h.host.blockMerge(refused.pr.ref, "policy");
    const { queued } = await refused.merge();
    assert.deepEqual(notices(queued), ["forge-not-mergeable"]);
    assert.equal(await refused.row(), null, "nothing was written, so a retry may try again");
  });

  it("waits for the reset of a rate limit and then merges", async () => {
    const s = scene();
    const reset = new Date(s.h.clock.now().getTime() + 10 * MINUTE);
    s.h.host.rateLimit("prs.merge", reset, { times: 1 });
    const { job, queued } = await s.merge();
    assert.equal(job.state, "queued");
    assert.ok(job.availableAt >= reset);
    assert.deepEqual(notices(queued), []);
    assert.equal(await s.row(), null);
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  it("sends nothing when consent, a hold or the owner changes right before the write", async () => {
    const consent = atTheEnd((s) => s.h.host.editPr(s.pr.ref, { labels: [] }));
    assert.equal((await consent.merge()).job.outcome?.reason, "no-consent");

    const by = { id: "u-mona", login: "mona" };
    const hold = atTheEnd((s) => s.h.holds.place(s.key, "comment:9", "held by command", by));
    const back = await hold.merge();
    assert.equal(back.job.outcome?.reason, "hold");
    assert.equal(merges(back.queued)[0]?.payload["execute"], undefined, "the gate says why");

    const owner = atTheEnd((s) => (s.h.epoch = 2));
    const lost = await owner.merge();
    assert.equal(lost.result, "requeued", "the owner of the repository decides about this merge");
    for (const s of [consent, hold, owner]) {
      assert.equal(s.sent("prs.merge"), 0);
      if (s !== owner) assert.equal(await s.row(), null);
    }
    owner.h.clock.advance(5_000);
    const again = owner.h.jobFor("run.merge", owner.pr.ref, {}, "execute");
    assert.equal((await owner.h.run(again)).job.outcome?.reason, "merged");
    assert.equal(owner.sent("prs.merge"), 1);

    const unread = atTheEnd((s) => {
      s.h.holds.active = () => Promise.reject(new Error("store down"));
    });
    assert.notEqual((await unread.merge()).job.outcome?.kind, "done");
    assert.equal(unread.sent("prs.merge"), 0);
  });

  it("the call itself names the expected head, so a head that moves after every read is not merged", async () => {
    const s = asItLeaves((scene) => scene.h.host.pushHead(scene.pr.ref));
    const { job, queued } = await s.merge();
    assert.equal(s.sent("prs.merge"), 1, "sent, and refused by the code host");
    assert.equal(s.h.host.peekPr(s.pr.ref).state, "open");
    assert.equal(job.outcome?.reason, "head-moved");
    assert.deepEqual(notices(queued), []);
    assert.equal(await s.row(), null, "a proven refusal frees the effect");
  });

  it("sends nothing when the lease is lost", async () => {
    const lost = scene();
    // The ledger's answer when the job's lease no longer matches.
    lost.h.effects.markAttempted = () => Promise.resolve(false);
    const { job } = await lost.merge();
    assert.notEqual(job.outcome?.kind, "done");
    assert.equal(lost.sent("prs.merge"), 0);
    assert.equal((await lost.row())?.state, "reserved", "never sent: the next holder plans again");
  });

  it("hands what the gate blocks back to the gate, and waits for the operator's switch itself", async () => {
    const red = scene();
    red.h.world.checks = "red";
    const back = await red.merge();
    assert.deepEqual(notices(back.queued), []);
    assert.equal(merges(back.queued)[0]?.payload["execute"], undefined);

    const off = scene();
    off.h.world.killSwitch = true;
    const { queued } = await off.merge();
    assert.deepEqual(notices(queued), ["kill-switch"]);
    const again = merges(queued)[0];
    assert.deepEqual(again?.payload, {
      ...{ headSha: off.pr.headSha, execute: true },
      waitsFor: "kill-switch",
    });
    assert.equal(again.availableAt.getTime(), off.h.clock.now().getTime() + 15 * MINUTE);
    assert.equal(off.sent("prs.merge"), 0);
    off.h.world.killSwitch = false;
    assert.equal((await off.merge()).job.outcome?.reason, "merged", "lifted: the same job merges");
    // A switch nobody could read is not said to be on, but nothing is merged either.
    const unread = scene();
    Object.defineProperty(unread.h.world, "killSwitch", {
      get: () => assert.fail("no database"),
      configurable: true,
    });
    const tried = await unread.merge();
    assert.notEqual(tried.job.outcome?.kind, "done", "the worker tries again, with its own bound");
    assert.deepEqual(notices(tried.queued), []);
    assert.equal(unread.sent("prs.merge"), 0);
    Object.defineProperty(unread.h.world, "killSwitch", { value: false });
    assert.equal((await unread.merge()).job.outcome?.reason, "merged", "readable again");
    assert.equal(red.sent("prs.merge"), 0);
  });

  it("a kill switch that stays unreadable ends in one notice that names it, and nothing is merged", async () => {
    const s = scene();
    Object.defineProperty(s.h.world, "killSwitch", { get: () => assert.fail("no database") });
    const job = s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha, execute: true }, "x");
    let ran = await s.h.run(job);
    for (let tries = 1; tries < 6; tries += 1) {
      assert.deepEqual(notices(ran.queued), [], `try ${String(tries)} says nothing`);
      s.h.clock.advance(6 * MINUTE);
      ran = await s.h.run(job);
    }
    assert.deepEqual(
      [ran.job.outcome?.kind, ran.job.outcome?.reason],
      [...["failed", "kill-switch-unreadable"]],
    );
    assert.deepEqual(notices(ran.queued), ["kill-switch-unreadable"]);
    const [notice] = ran.queued.filter(({ kind }) => kind === "run.notice");
    assert.ok(notice);
    const { kind, threadKey, dedupeKey, payload } = notice;
    await s.h.run({ kind, threadKey, dedupeKey, payload });
    await s.h.run({ kind, threadKey, dedupeKey: `${dedupeKey}:again`, payload });
    const posted = s.h.host.peekComments({ kind: "pr", ...s.pr.ref }).map(({ body }) => body);
    assert.equal(posted.length, 1);
    assert.match(posted[0] ?? "", /could not read whether an operator stopped all merging/u);
    assert.doesNotMatch(posted[0] ?? "", /no database|TransientError/u);
    assert.equal(s.sent("prs.merge"), 0);
  });

  it("writes switched off before the job ran, or under the plan, send nothing", async () => {
    const off = scene();
    off.h.mode = "off";
    const stopped = await off.merge();
    assert.equal(stopped.job.outcome?.reason, "writes-off");
    assert.deepEqual(notices(stopped.queued), ["writes-off"]);
    const late = scene();
    betweenPlanAndWrite(late, () => (late.h.mode = "off"));
    await late.merge();
    for (const s of [off, late]) assert.equal(s.sent("prs.merge"), 0);
  });

  it("waits for a freeze to end with one notice and a job at that time", async () => {
    const s = scene();
    const now = s.h.clock.now().getTime();
    const until = new Date(now + 60 * MINUTE);
    const freeze = {
      from: new Date(now - MINUTE),
      to: until,
      label: "holiday",
    };
    s.h.mergeConfig = { ...s.h.mergeConfig, freezes: [freeze] };
    const { queued } = await s.merge();
    assert.deepEqual(notices(queued), ["merge-freeze"]);
    assert.equal(merges(queued)[0]?.availableAt.getTime(), until.getTime());
    s.h.clock.advance(61 * MINUTE);
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  const kept: Readonly<Record<string, (s: Scene) => unknown>> = {
    "that another open pull request merges into": ({ h, pr }) =>
      h.host.addPr({ baseBranch: pr.headBranch }),
    "that another open pull request comes from": ({ h, pr }) =>
      h.host.addPr({ headBranch: pr.headBranch, headSha: pr.headSha, baseBranch: "release/1" }),
    "that is the default branch": ({ h, pr }) =>
      h.host.addRepo(pr.ref.repo.slug, { defaultBranch: pr.headBranch }),
    "when the default branch cannot be read": ({ h }) => {
      h.host.fail("repo.defaultBranch", "forbidden");
    },
    "that moved": ({ h, pr }) => {
      h.host.setBranch(pr.ref.repo, pr.headBranch, "f".repeat(40));
    },
    "when the pull requests cannot be listed": ({ h }) => {
      h.host.fail("prs.list", "forbidden");
    },
    "that the configuration protects": ({ h }) => {
      h.mergeConfig = { ...h.mergeConfig, protectedBranches: ["feature/*"] };
    },
    "that the configuration merges into": ({ h, pr }) => {
      h.mergeConfig = { ...h.mergeConfig, baseBranches: [pr.headBranch] };
    },
  };
  for (const [what, arrange] of Object.entries(kept)) {
    it(`merges and keeps a branch ${what}`, async () => {
      const s = scene();
      // Named, so that the gate does not ask for the default branch: only the deletion does.
      s.h.world.baseBranches = [s.pr.baseBranch];
      arrange(s);
      assert.equal((await s.merge()).job.outcome?.reason, "merged");
      assert.equal(s.sent("repo.deleteBranch"), 0);
      assert.equal(await s.row(BRANCH_DELETE_EFFECT), null);
    });
  }

  for (const kind of ["forbidden", "protected_branch", "validation"] as const) {
    it(`ends the merge when the code host refuses the deletion (${kind}), and says why the branch stays`, async () => {
      const s = scene();
      s.h.host.fail("repo.deleteBranch", kind);
      const { job, queued } = await s.merge();
      assert.deepEqual([job.outcome?.kind, job.outcome?.reason], ["done", "merged"]);
      assert.deepEqual(notices(queued), []);
      assert.equal(s.h.log.events.filter(({ name }) => name === "merge.done").length, 1);
      const reason = `refused-${kind.replace("_", "-")}`;
      assert.equal(
        s.h.log.events.filter(({ name }) => name === "merge.branch").at(-1)?.fields["reason"],
        reason,
      );
      assert.equal(await s.row(BRANCH_DELETE_EFFECT), null);
    });
  }

  it("never fails a finished merge for a deletion that goes wrong, whatever was spent at this head", async () => {
    const limited = new RateLimited("slow down", "primary", new Date(0));
    for (const failure of ["transient", limited, new Error("a bug")] as const) {
      const s = scene();
      const retryBudget = new MemoryRetryBudget();
      const at = { threadKey: s.key, head: s.pr.headSha, step: "run.merge" };
      for (let n = 0; n < DEFAULT_RETRY_POLICY.maxAttempts; n += 1) {
        await retryBudget.spend(at, "attempt");
      }
      s.h.host.fail("repo.deleteBranch", failure);
      const { job, queued } = await s.h.run(
        s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha, execute: true }, "x"),
        { retryBudget, headReader: { headOf: () => Promise.resolve(s.pr.headSha) } },
      );
      assert.deepEqual([job.state, job.outcome?.reason, notices(queued)], ["done", "merged", []]);
      const told = s.h.log.events.filter(({ name }) => /^merge\.(done|branch)$/u.test(name));
      assert.deepEqual(
        told.map(({ name, fields }) => [name, fields["reason"]]),
        [
          ["merge.done", undefined],
          ["merge.branch", "safe"],
          ["merge.branch", "outcome-unknown"],
        ],
      );
    }
  });

  it("deletes a branch although a fork has an open pull request from one of that name", async () => {
    const s = scene();
    s.h.host.addPr({ headBranch: s.pr.headBranch, headIsFork: true });
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(s.sent("repo.deleteBranch"), 1);
  });

  it("an ending that leaves the pull request open with nothing queued counts as finished", async () => {
    const endings: [string, Partial<MergeConfig>, ((s: Scene) => unknown)?][] = [
      ["merge-dry-run", { mode: "dry-run" }],
      ["merge-marked-ready", { mode: "manual" }],
      ["merge-shadowed", {}, ({ h }) => (h.mode = "shadow")],
      [
        "already-armed",
        { mode: "auto-merge" },
        // Somebody else asked the code host to merge it.
        ({ h, pr }) => h.host.editPr(pr.ref, { autoMerge: true }),
      ],
    ];
    for (const [reason, config, prepare] of endings) {
      const s = scene(config);
      prepare?.(s);
      const at = { host: s.h.deps.forges.get("main"), repo: s.pr.ref.repo };
      const finished = () => finishedAt(s.h.deps, at, s.key, s.pr.headSha);
      assert.equal(await finished(), false, reason);
      const { job, queued } = await s.merge();
      assert.deepEqual([job.outcome?.reason, queued.length], [reason, 0]);
      assert.equal(await finished(), true, reason);
      // What was only held back in shadow mode is not finished for a live run.
      s.h.mode = "live";
      assert.equal(await finished(), reason !== "merge-shadowed", reason);
    }
    // Whoever reopens it may count on a look, also when that event is lost.
    const s = scene();
    s.h.host.editPr(s.pr.ref, { state: "closed" });
    assert.equal((await s.merge()).job.outcome?.reason, "closed");
    const at = { host: s.h.deps.forges.get("main"), repo: s.pr.ref.repo };
    assert.equal(await finishedAt(s.h.deps, at, s.key, s.pr.headSha), false, "closed");
  });

  describe("a branch that changes while its deletion is prepared", () => {
    /** Merges, and runs `change` when consent is read before the deletion. */
    async function mergeAndChange(change: (s: Scene) => void): Promise<Scene> {
      const s: Scene = scene({}, (h) => ({
        readConsent: async (pr) => {
          const consent = await h.deps.readConsent(pr);
          if (h.host.peekPr(pr).state === "merged") change(s);
          return consent;
        },
      }));
      s.h.host.addPr({ baseBranch: "main" });
      assert.equal((await s.merge()).job.outcome?.reason, "merged");
      return s;
    }

    it("is kept when another pull request is pointed at it", async () => {
      const s = await mergeAndChange(({ h, pr }) => {
        h.host.editPr({ ...pr.ref, number: pr.ref.number + 1 }, { baseBranch: pr.headBranch });
      });
      assert.equal(s.sent("repo.deleteBranch"), 0);
    });

    it("is kept when somebody pushes to it", async () => {
      const s = await mergeAndChange(({ h, pr }) => {
        h.host.setBranch(pr.ref.repo, pr.headBranch, "f".repeat(40));
      });
      assert.equal(s.sent("repo.deleteBranch"), 0);
    });

    it("is kept when somebody pushes to it after it was found safe", async () => {
      const s = scene();
      const once = s.h.effects.once.bind(s.h.effects);
      // The deletion is recorded as the next thing to do, and everything is read again when its turn comes.
      s.h.effects.once = (threadKey, kind, ...rest) => {
        if (kind === BRANCH_DELETE_EFFECT) {
          s.h.host.setBranch(s.pr.ref.repo, s.pr.headBranch, "f".repeat(40));
        }
        return once(threadKey, kind, ...rest);
      };
      assert.equal((await s.merge()).job.outcome?.reason, "merged");
      assert.equal(s.sent("repo.deleteBranch"), 0);
      const tip = await s.h.host.repo.branchHead(s.pr.ref.repo, s.pr.headBranch);
      assert.equal(tip, "f".repeat(40));
      assert.equal(await s.row(BRANCH_DELETE_EFFECT), null);
    });

    it("is read last, its tip and who uses it together", async () => {
      const s = await mergeAndChange(() => undefined);
      assert.equal(s.sent("repo.deleteBranch"), 1);
      const ops = s.h.host.calls.map(({ op }) => op);
      const deletion = ops.indexOf("repo.deleteBranch");
      const last = ops.slice(ops.lastIndexOf("prs.merge", deletion), deletion).slice(-12);
      for (const op of ["repo.branchHead", "repo.defaultBranch", "prs.list", "comments.list"]) {
        assert.ok(last.includes(op as (typeof last)[number]), op);
      }
    });

    for (const [what, reason, change] of [
      [
        "the opt-in ends",
        "no-consent",
        ({ h, pr }: Scene) => h.host.editPr(pr.ref, { labels: [] }),
      ],
      [
        "somebody says off, and no event of it arrived",
        "no-consent",
        ({ h, pr }: Scene) => {
          h.clock.advance(1_000);
          h.host.addComment({ kind: "pr", ...pr.ref }, MONA, "bot:off");
        },
      ],
      [
        "another pull request is pointed at it",
        "has-dependent-pull-requests",
        ({ h, pr }: Scene) => h.host.addPr({ baseBranch: pr.headBranch }),
      ],
      [
        "somebody pushes to it",
        "branch-moved",
        ({ h, pr }: Scene) => {
          h.host.setBranch(pr.ref.repo, pr.headBranch, "f".repeat(40));
        },
      ],
    ] as const) {
      it(`is kept when ${what} while the deletion waits for its turn`, async () => {
        const s = scene();
        s.h.host.whileWaiting("repo.deleteBranch", () => change(s));
        assert.equal((await s.merge()).job.outcome?.reason, "merged");
        assert.equal(s.sent("repo.deleteBranch"), 0);
        assert.equal(await s.row(BRANCH_DELETE_EFFECT), null);
        const told = s.h.log.events.filter(({ name }) => name === "merge.branch").at(-1)?.fields;
        assert.deepEqual([told?.["delete"], told?.["reason"]], [false, reason]);
      });
    }
  });

  it("shadow: forecasts no deletion of a branch another open pull request targets or that it cannot check", async () => {
    const targeted = scene();
    targeted.h.host.addPr({ baseBranch: targeted.pr.headBranch });
    const unread = scene();
    unread.h.host.fail("prs.list", "forbidden");
    for (const s of [targeted, unread]) {
      s.h.mode = "shadow";
      assert.equal((await s.merge()).job.outcome?.reason, "merge-shadowed");
      assert.equal(await s.row(BRANCH_DELETE_EFFECT), null);
    }
  });

  it("dry run: plans, logs, records no merge and sends nothing", async () => {
    const s = scene({ mode: "dry-run" });
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merge-dry-run");
    assert.deepEqual(queued, []);
    assert.deepEqual(s.h.host.writes(), []);
    assert.equal(await s.row(), null);
    assert.ok(s.h.events().includes("effect.would"));
  });

  it("manual mode: a hold placed while the job runs keeps the pull request from being called ready", async () => {
    const s = scene({ mode: "manual" });
    const by = { id: "u-mona", login: "mona" };
    // The operator's switch is read as planning ends: the hold comes after that and before the comment.
    Object.defineProperty(s.h.world, "killSwitch", {
      get: () => {
        void s.h.holds.place(s.key, "comment:9", "held by command", by);
        return false;
      },
    });
    assert.equal((await s.merge()).job.outcome?.reason, "hold");
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("manual mode: what changes while the comment waits keeps the pull request from being called ready", async () => {
    const by = { id: "u-mona", login: "mona" };
    for (const [reason, change] of [
      ["hold", (s: Scene) => s.h.holds.place(s.key, "comment:9", "held by command", by)],
      ["facts-changed", (s: Scene) => (s.h.world.checks = "red")],
    ] as const) {
      const s = scene({ mode: "manual" });
      s.h.host.whileWaiting("comments.post", () => change(s));
      const { job, queued } = await s.merge();
      assert.equal(job.outcome?.reason, reason);
      assert.equal(merges(queued).length, 1, "the gate looks again");
      assert.equal(s.sent("comments.post"), 0);
      assert.equal(await s.row(READY_EFFECT), null);
    }
  });

  it("manual mode: one comment, however often the job runs", async () => {
    const s = scene({ mode: "manual" });
    assert.equal((await s.merge()).job.outcome?.reason, "merge-marked-ready");
    await s.merge();
    assert.equal(s.sent("comments.post"), 1);
    assert.equal(s.sent("prs.merge"), 0);
    assert.equal((await s.row(READY_EFFECT))?.state, "confirmed");
  });

  it("manual mode: keeps looking while another program merges on Hail's check", async () => {
    const s = scene({ mode: "manual" });
    assert.ok(s.h.settings !== null);
    s.h.settings = { ...s.h.settings, reviewCheck: "hail/review", clearCheck: "hail/clear" };
    /** The look that the end of the wait plans: the gate, and the step after it. */
    const look = async (): Promise<Job[]> => {
      await s.h.store.supersedeQueued(s.key, "test");
      s.h.clock.advance(10 * 60_000);
      assert.equal((await s.h.waits.takeExpired(s.h.clock.now(), 10)).length, 1);
      const [job] = await s.h.store.list({ threadKey: s.key, states: ["queued"] });
      assert.ok(job?.kind === "run.merge");
      const { kind, threadKey, dedupeKey, payload } = job;
      return [...(await s.h.run({ kind, threadKey, dedupeKey, payload })).queued];
    };
    await s.merge();
    const [execute, ...others] = await look();
    assert.deepEqual([execute?.payload["execute"], others], [true, []]);
    await s.merge();
    assert.equal(s.sent("comments.post"), 1, "still one comment");

    s.h.host.setMergeability(s.pr.ref, { conflicts: "conflicting", hostVerdict: "blocked" });
    assert.deepEqual(
      (await look()).map(({ kind }) => kind),
      ["run.resolve-conflict"],
    );
  });

  it("shadow: moves as live does with every record flagged, then merges for real once live", async () => {
    const live = scene();
    const s = scene();
    s.h.mode = "shadow";
    await live.merge();
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merge-shadowed");
    const done = s.h.log.events.find(({ name }) => name === "merge.done");
    assert.deepEqual([done?.fields?.["shadow"], done?.fields?.["mode"]], [true, "direct"]);
    assert.deepEqual(queued, []);
    assert.deepEqual(s.h.host.writes(), []);
    assert.deepEqual(await storeState(s.h), await storeState(live.h));
    assert.equal((await s.row())?.detail?.["shadow"], true);
    assert.equal((await s.row(BRANCH_DELETE_EFFECT))?.detail?.["shadow"], true);
    assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");

    s.h.mode = "live";
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(s.sent("prs.merge"), 1);
    assert.equal(s.sent("repo.deleteBranch"), 1);
    const real = await s.row(MERGE_EFFECT, `${s.pr.headSha}:live`);
    assert.equal(real?.detail?.["state"], "merged");
    assert.equal(real.detail["shadow"], undefined);
  });

  describe("a write mode that flips around the call", () => {
    /**
     * After the attempt is on record the mode answers `modes` in turn, then
     * the last one: first the executor's own check, then the write guard.
     */
    const flipping = (from: WriteMode, modes: readonly WriteMode[]): Scene => {
      const s = scene();
      let mode = from;
      let left: WriteMode[] | null = null;
      Object.defineProperty(s.h, "mode", {
        get: () => {
          if (left !== null) mode = left.shift() ?? mode;
          return mode;
        },
        set: (value: WriteMode) => {
          left = null;
          mode = value;
        },
      });
      const { effects } = s.h;
      const mark = effects.markAttempted.bind(effects);
      effects.markAttempted = async (...args) => {
        const marked = await mark(...args);
        if (args[1] !== MERGE_EFFECT) return marked;
        assert.equal((await s.row())?.state, "attempted", "on record before anything can leave");
        left ??= [...modes];
        return marked;
      };
      return s;
    };

    for (const [from, to] of [
      ["shadow", "live"],
      ["live", "shadow"],
      ["live", "off"],
      ["shadow", "off"],
    ] as const) {
      it(`${from} to ${to} before the call: nothing is sent and the job plans again`, async () => {
        const s = flipping(from, [to]);
        const { job } = await s.merge();
        assert.equal(job.state, "queued");
        assert.equal(s.sent("prs.merge"), 0);
        assert.equal(await s.row(), null);
      });
    }

    it("shadow to live inside the call: the real call is on record and never sent again", async () => {
      const s = flipping("shadow", ["shadow", "live"]);
      s.h.host.fail("prs.merge", "transient", { times: 1 });
      const { job, queued } = await s.merge();
      assert.equal(s.sent("prs.merge"), 1, "the guard let it through");
      assert.equal(job.outcome?.reason, "merge-unconfirmed");
      assert.equal(merges(queued).length, 1);
      const row = await s.row();
      assert.deepEqual([row?.state, row?.detail?.["shadow"]], ["attempted", undefined]);
      for (const mode of ["live", "shadow", "live"] as const) {
        s.h.mode = mode;
        await s.merge();
      }
      assert.equal(s.sent("prs.merge"), 1);
    });

    it("shadow to live inside the call that succeeds: recorded as a real merge", async () => {
      const s = flipping("shadow", ["shadow", "live"]);
      assert.equal((await s.merge()).job.outcome?.reason, "merged");
      const row = await s.row();
      assert.deepEqual([row?.state, row?.detail?.["shadow"]], ["confirmed", undefined]);
      assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
      assert.equal(s.sent("prs.merge"), 1);
    });

    it("live to shadow inside the call: held back by the guard, so planned again", async () => {
      const s = flipping("live", ["live", "shadow"]);
      const { job } = await s.merge();
      assert.equal(job.state, "queued");
      assert.equal(s.sent("prs.merge"), 0);
      assert.equal(await s.row(), null);
    });

    it("live to shadow after a call without an answer: shadow settles it by reading", async () => {
      const s = scene();
      s.h.host.whenSent("prs.merge", () => (s.h.mode = "shadow"));
      s.h.host.fail("prs.merge", "transient", { times: 1 });
      await s.merge();
      assert.equal((await s.merge()).job.outcome?.reason, "merge-unconfirmed");
      assert.equal((await s.row())?.state, "attempted");
      assert.equal(s.sent("prs.merge"), 1);
    });

    it("live: a job lost after the attempt is on record sends nothing and settles nothing", async () => {
      const s = scene();
      const { store, effects } = s.h;
      const mark = effects.markAttempted.bind(effects);
      const beat = store.heartbeat.bind(store);
      effects.markAttempted = async (...args) => {
        const marked = await mark(...args);
        if (args[1] === MERGE_EFFECT) {
          store.heartbeat = () => Promise.resolve(false);
          effects.leaseLost = true;
        }
        return marked;
      };
      await s.merge();
      assert.equal(s.sent("prs.merge"), 0);
      assert.equal((await s.row())?.state, "attempted", "this worker may not write any more");
      assert.ok(s.h.events().includes("job.lease-lost"), s.h.events().join(" "));
      assert.ok(!s.h.events().some((name) => name.startsWith("merge.")), s.h.events().join(" "));

      Object.assign(effects, { markAttempted: mark, leaseLost: false });
      store.heartbeat = beat;
      s.h.clock.advance(10 * MINUTE);
      assert.equal((await store.reap(300)).requeued.length, 1);
      assert.equal((await s.merge()).job.outcome?.reason, "merged", "the next holder sends it");
      assert.equal(s.sent("prs.merge"), 1);
      assert.ok(s.h.events().includes("merge.attempt-taken-back"));
    });

    for (const [ending, stop] of [
      ["is stopped", (s: Scene) => void (s.h.world.killSwitch = true)],
      ["cannot be read", (s: Scene) => s.h.host.fail("prs.get", "transient", { times: 1 })],
      ["finds shadow mode", (s: Scene) => void (s.h.mode = "shadow")],
    ] as const) {
      it(`live: a job that lost its claim while its last look ${ending} leaves the next holder's request alone`, async () => {
        const s = scene();
        const { effects } = s.h;
        const mark = effects.markAttempted.bind(effects);
        const release = effects.release.bind(effects);
        effects.markAttempted = async (...args) => {
          const marked = await mark(...args);
          if (args[1] === MERGE_EFFECT) stop(s);
          return marked;
        };
        let taken = 0;
        effects.release = async (...args) => {
          if (args[1] === MERGE_EFFECT && taken === 0) {
            taken += 1;
            // Now the next holder has taken the row back, made its own attempt and sent it.
            await effects.takeBackNeverLeft(s.key, MERGE_EFFECT, s.pr.headSha, B);
            await effects.reserve(s.key, MERGE_EFFECT, s.pr.headSha, s.pr.headSha);
            await mark(s.key, MERGE_EFFECT, s.pr.headSha, B, true);
            await effects.markLeaving(s.key, MERGE_EFFECT, s.pr.headSha, B);
            effects.leaseLost = true;
          }
          return release(...args);
        };
        await s.merge();
        assert.equal(taken, 1, "it came to give its attempt back");
        assert.deepEqual(
          (await s.row())?.detail,
          { left: true },
          "the row of the next holder stays",
        );

        Object.assign(effects, { markAttempted: mark, release, leaseLost: false });
        Object.assign(s.h, { mode: "live" });
        s.h.world.killSwitch = false;
        s.h.clock.advance(10 * MINUTE);
        await s.h.store.reap(300);
        for (let n = 0; n < 4; n += 1) await s.merge();
        assert.equal(s.sent("prs.merge"), 0, "the one request is that of the next holder");
      });
    }

    for (const [when, says] of [
      ["the mark is written, before the request", true],
      ["the attempt, by a version that writes no mark", false],
    ] as const) {
      it(`live: after a crash when ${when}, nothing is sent a second time`, async () => {
        const s = scene();
        const { effects } = s.h;
        await effects.reserve(s.key, MERGE_EFFECT, s.pr.headSha, s.pr.headSha);
        const lease = B;
        await effects.markAttempted(s.key, MERGE_EFFECT, s.pr.headSha, lease, says);
        if (says) await effects.markLeaving(s.key, MERGE_EFFECT, s.pr.headSha, lease);
        for (let n = 0; n < 5; n += 1) await s.merge();
        assert.equal(s.sent("prs.merge"), 0);
        assert.equal((await s.row())?.state, "attempted", "settled by reading only");
      });
    }

    it("live: sends nothing when it cannot be recorded that the request leaves", async () => {
      const s = scene();
      const { effects } = s.h;
      const leaving = effects.markLeaving.bind(effects);
      effects.markLeaving = () => Promise.reject(new TransientError("the database is away"));
      assert.equal((await s.merge()).job.state, "queued");
      assert.deepEqual([s.sent("prs.merge"), await s.row()], [0, null]);
      effects.markLeaving = leaving;
      assert.equal((await s.merge()).job.outcome?.reason, "merged");
      assert.equal(s.sent("prs.merge"), 1);
    });

    for (const [back, left] of [
      ["is back at once", undefined],
      ["stays away", "attempted"],
    ] as const) {
      it(`live: an unreadable lease at the merge sends nothing, and the database ${back}`, async () => {
        const s = scene();
        const { store, effects } = s.h;
        const away = () => Promise.reject(new Error("the database is away"));
        const mark = effects.markAttempted.bind(effects);
        const release = effects.release.bind(effects);
        const beat = store.heartbeat.bind(store);
        effects.markAttempted = async (...args) => {
          const marked = await mark(...args);
          if (args[1] === MERGE_EFFECT) {
            store.heartbeat = away;
            if (left !== undefined) effects.release = away;
          }
          return marked;
        };
        const { job } = await s.merge();
        assert.equal(job.state, "queued");
        assert.equal(s.sent("prs.merge"), 0);
        assert.equal((await s.row())?.state, left, "taken back only while the job is still ours");

        Object.assign(effects, { markAttempted: mark, release });
        store.heartbeat = beat;
        assert.equal((await s.merge()).job.outcome?.reason, "merged");
        assert.equal(s.sent("prs.merge"), 1);
      });
    }

    it("shadow: a lost lease sends nothing", async () => {
      const s = scene();
      s.h.mode = "shadow";
      s.h.effects.markAttempted = () => Promise.resolve(false);
      const { job } = await s.merge();
      assert.notEqual(job.outcome?.kind, "done");
      assert.ok(!s.h.events().includes("effect.would"));
    });
  });

  it("stops with one notice per head when no gate is configured or writes are off", async () => {
    const none = scene({}, () => ({ gateFor: () => null }));
    const off = scene();
    off.h.mode = "off";
    const { h, pr, key } = off;
    for (const s of [none, off]) {
      const reason = s === none ? "gate-not-configured" : "writes-off";
      const gate = await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha }));
      assert.deepEqual(notices(gate.queued), [reason]);
      const { queued } = await s.merge();
      assert.deepEqual(notices(queued), [reason]);
      assert.equal(s.sent("prs.merge"), 0);
    }
    // Nothing can be posted while writes are off: the stop is logged once and stands until they are on.
    const tell = async (): Promise<unknown> => {
      const [job] = (await h.store.list({ states: ["queued"] })).filter(
        (item) => item.kind === "run.notice",
      );
      assert.ok(job);
      await h.store.supersedeQueued(key, "test", ["run.notice"]);
      const told = await h.run(h.jobFor("run.notice", pr.ref, { ...job.payload }));
      return told.job.outcome?.reason;
    };
    assert.equal(await tell(), "writes-off");
    await off.merge();
    assert.equal(await tell(), "writes-off");
    assert.equal(h.events().filter((name) => name === "notice.withheld").length, 1);
    assert.deepEqual(h.host.writes(), []);
    const terminal = { threadKey: key, kind: TERMINAL_NOTICE_EFFECT, key: pr.headSha };
    const target = { host: h.deps.forges.get(pr.ref.repo.forgeId), repo: pr.ref.repo };
    assert.equal(await isDone(h.deps, target, terminal), true);
    h.mode = "live";
    assert.equal(await isDone(h.deps, target, terminal), false, "nobody was told");
  });

  it("a write mode that turns to shadow under the plan sends nothing and records no merge", async () => {
    const s = scene();
    betweenPlanAndWrite(s, () => (s.h.mode = "shadow"));
    const { job } = await s.merge();
    assert.equal(job.state, "queued", "planned again in the new mode");
    assert.equal(s.sent("prs.merge"), 0);
    assert.equal(await s.row(), null);
  });

  describe("merge queue", () => {
    const queued = (): Scene => {
      const s = scene({ mode: "queue" });
      s.h.host.enableMergeQueue(s.pr.ref.repo, s.pr.baseBranch);
      return s;
    };

    it("enqueues once and follows the entry until the queue merged it", async () => {
      const s = queued();
      const first = await s.merge();
      assert.equal(first.job.outcome?.reason, "merge-enqueued");
      assert.equal(merges(first.queued).length, 1);
      assert.equal((await s.merge()).job.outcome?.reason, "merge-queued");
      await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
      s.h.host.setQueueState(s.pr.ref, null);
      assert.equal((await s.merge()).job.outcome?.reason, "merged");
      assert.equal(s.sent("mergeQueue.enqueue"), 1);
    });

    it("follows an entry that is already in the queue when the code host refuses a second one", async () => {
      const s = asItLeaves(
        async (scene) => {
          if (scene.sent("mergeQueue.enqueue") > 0) return;
          await scene.h.host.need("mergeQueue").enqueue(scene.pr.ref, scene.pr.headSha);
          scene.h.host.fail("mergeQueue.enqueue", "validation", { times: 1 });
        },
        { mode: "queue" },
      );
      s.h.host.enableMergeQueue(s.pr.ref.repo, s.pr.baseBranch);
      const { job, queued: next } = await s.merge();
      assert.equal(job.outcome?.reason, "merge-enqueued");
      assert.deepEqual(notices(next), []);
      assert.equal(merges(next).length, 1);
    });

    describe("an entry somebody else made", () => {
      const foreign = async (): Promise<Scene> => {
        const s = queued();
        await s.h.host.need("mergeQueue").enqueue(s.pr.ref, s.pr.headSha);
        for (let look = 0; look < 2; look += 1) {
          const { job, queued: next } = await s.merge();
          assert.equal(job.outcome?.reason, "already-queued");
          assert.deepEqual(notices(next), []);
          const again = merges(next)[0]?.availableAt.getTime() ?? 0;
          assert.equal(again - s.h.clock.now().getTime(), 5 * 60_000);
          s.h.clock.advance(5 * 60_000);
        }
        return s;
      };
      const drop = (s: Scene): void => s.h.host.setQueueState(s.pr.ref, null);

      it("is followed; when it leaves without a merge, one notice says so and Hail does not queue the head", async () => {
        const s = await foreign();
        drop(s);
        const at = s.h.clock.now().toISOString();
        s.h.host.setQueueRemoval(s.pr.ref, { at, reason: "conflict" });
        const once = await s.merge();
        assert.equal(once.job.outcome?.reason, "merge-queue-unknown");
        assert.deepEqual(notices(once.queued), []);
        s.h.clock.advance(60_000);
        const told = (await s.merge()).queued;
        assert.deepEqual(notices(told), ["queue-entry-gone"]);
        assert.match(
          JSON.stringify(told),
          /conflict.*No request on Hail's record had put it there/,
        );
        assert.deepEqual((await s.row(QUEUE_FAILURE_EFFECT))?.detail, {
          reason: "queue-entry-gone",
        });
        assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
        assert.equal(s.sent("mergeQueue.enqueue"), 1, "only the other one's");
        assert.equal(s.sent("mergeQueue.dequeue"), 0);
      });

      it("is recorded as merged when the code host says that it was merged", async () => {
        const s = await foreign();
        await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
        drop(s);
        const { job, queued: next } = await s.merge();
        assert.equal(job.outcome?.reason, "merged");
        assert.deepEqual(notices(next), []);
        assert.equal((await s.row())?.detail?.["state"], "merged");
      });

      it("that stays longer than the limit is told of, and followed on", async () => {
        const s = await foreign();
        s.h.clock.advance(s.h.mergeConfig.queueStuckAfterMs);
        const { queued: next } = await s.merge();
        assert.deepEqual(notices(next), ["queue-stuck"]);
        assert.equal(merges(next).length, 1);
      });

      it("that is back at the second look goes on being followed", async () => {
        const s = await foreign();
        drop(s);
        await s.merge();
        await s.h.host.need("mergeQueue").enqueue(s.pr.ref, s.pr.headSha);
        s.h.clock.advance(60_000);
        assert.equal((await s.merge()).job.outcome?.reason, "already-queued");
        drop(s);
        assert.equal((await s.merge()).job.outcome?.reason, "merge-queue-unknown", "a new wait");
      });

      it("is followed on while the facts cannot be read, with one notice after half an hour", async () => {
        const s = await foreign();
        s.h.host.fail("prs.get", "transient");
        const told: unknown[] = [];
        for (let look = 0; look < 8; look += 1) {
          const { job, queued: next } = await s.merge();
          assert.equal(job.outcome?.reason, "merge-queue-unknown", String(look));
          assert.equal(merges(next).length, 1);
          told.push(...notices(next));
          s.h.clock.advance(5 * 60_000);
        }
        assert.deepEqual(
          told,
          ["queue-entry-unreadable", "queue-entry-unreadable"],
          "one post: same head and reason",
        );
      });
    });

    it("needs two looks to call a missing entry an eviction, then tells once and does not enqueue again", async () => {
      const s = queued();
      await s.merge();
      s.h.host.setQueueState(s.pr.ref, null);
      const once = await s.merge();
      assert.equal(once.job.outcome?.reason, "merge-queue-unknown");
      assert.deepEqual(notices(once.queued), []);
      assert.deepEqual(notices((await s.merge()).queued), ["queue-evicted"]);
      assert.equal((await s.row(QUEUE_FAILURE_EFFECT))?.state, "confirmed");
      assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
      assert.equal(s.sent("mergeQueue.enqueue"), 1);
    });

    describe("the notice of an eviction", () => {
      const BATCH = "b".repeat(40);
      /** A pull request the queue let go of, one look before Hail calls it an eviction. */
      const dropped = async (minutes = 1): Promise<Scene> => {
        const s = queued();
        await s.merge();
        const at = new Date(s.h.clock.now().getTime() + minutes * MINUTE).toISOString();
        const { host } = s.h;
        host.setQueueState(s.pr.ref, null);
        host.setQueueRemoval(s.pr.ref, { at, reason: "checks-failed", batchSha: BATCH });
        host.addPipeline(
          s.pr.ref.repo,
          { id: "77", key: "ci", ref: "queue", headSha: BATCH, status: "completed" },
          "✖ adds the total (2ms)\nAssertionError: 3 !== 4\n",
        );
        Object.assign(s.h.stage.facts, {
          queueChecks: (_repo: unknown, commit: string) => {
            assert.equal(commit, BATCH, "the commit the queue tested, not the head");
            return Promise.resolve({
              failed: [{ name: "unit", pipelineId: "77" }],
              running: false,
            });
          },
          checkLog: () => ({ maxBytes: 32_768, locateSecrets: () => [] }),
        });
        await s.merge();
        return s;
      };
      const told = async (s: Scene): Promise<string> => {
        const jobs = (await s.merge()).queued.filter((job) => job.kind === "run.notice");
        assert.equal(jobs.length, 1);
        assert.equal((await s.row(QUEUE_FAILURE_EFFECT))?.state, "confirmed");
        const detail = jobs[0]?.payload["detail"];
        assert.ok(typeof detail === "string");
        return detail;
      };

      it("names the check, the test and the error", async () => {
        const text = await told(await dropped());
        assert.match(text, /`unit` \(`adds the total`: `AssertionError: 3 !== 4`\)/u);
      });

      it("says that it could not be read, when a read fails or the record is of an earlier entry", async () => {
        const unread = /could not be read/u;
        const noRecord = await dropped();
        noRecord.h.host.fail("mergeQueue.lastRemoval", "transient");
        assert.match(await told(noRecord), unread);

        const noChecks = await dropped();
        const queueChecks = () => Promise.reject(new Error("no access"));
        Object.assign(noChecks.h.stage.facts, { queueChecks });
        assert.match(await told(noChecks), /because checks failed\. Which .* could not be read/u);

        assert.match(await told(await dropped(-1)), unread);
      });

      it("adds the place the check names, and does without when it cannot be read", async () => {
        const withRemarks = async (): Promise<Scene> => {
          const s = await dropped();
          Object.assign(s.h.stage.facts, {
            queueChecks: () =>
              Promise.resolve({
                failed: [{ name: "unit", pipelineId: "77", annotationsId: "5" }],
                running: false,
              }),
          });
          const path = "test/cart.test.ts";
          s.h.host.setAnnotations(s.pr.ref.repo, "5", [
            { path: ".github", line: 1, level: "failure", message: "exit code 1" },
            { path, line: 9, level: "failure", title: "adds the total" },
          ]);
          return s;
        };
        assert.match(await told(await withRemarks()), /4` at `test\/cart\.test\.ts:9`\)/u);
        const refused = await withRemarks();
        refused.h.host.fail("checks.annotations", "forbidden");
        assert.match(await told(refused), /`unit` \(`adds the total`: `[^`]+4`\)/u);
      });

      it("names the check alone when its log cannot be read", async () => {
        const s = await dropped();
        s.h.host.fail("ci.failedLog", "forbidden");
        assert.match(await told(s), /on the commit it tested: `unit`\./u);
      });
    });

    it("takes a rejected entry out, and goes back to the gate when the head moved", async () => {
      const rejected = queued();
      await rejected.merge();
      rejected.h.host.setQueueState(rejected.pr.ref, "unmergeable");
      assert.deepEqual(notices((await rejected.merge()).queued), ["queue-unmergeable"]);
      assert.equal(rejected.sent("mergeQueue.dequeue"), 1);

      const moved = queued();
      await moved.merge();
      const head = moved.h.host.pushHead(moved.pr.ref);
      const { job, queued: next } = await moved.merge();
      assert.equal(job.outcome?.reason, "head-moved");
      assert.equal(merges(next)[0]?.payload["headSha"], head);
    });

    it("reports an entry that is stuck and keeps following it", async () => {
      const s = queued();
      await s.merge();
      s.h.clock.advance(s.h.mergeConfig.queueStuckAfterMs + MINUTE);
      const { queued: next } = await s.merge();
      assert.deepEqual(notices(next), ["queue-stuck"]);
      assert.equal(merges(next).length, 1);
    });
  });
});
