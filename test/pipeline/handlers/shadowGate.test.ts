// The merge gate at a commit that only shadow mode has: what it judges, what it names as missing, and that it sends nothing.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { StoredShadowDecision } from "../../../src/core/shadowDecisions.js";
import type { MergeTerms, PullRequest, RulesLeftToHost } from "../../../src/forge/types.js";
import { gateHandler } from "../../../src/pipeline/handlers/gate.js";
import { finishedAt } from "../../../src/pipeline/handlers/finished.js";
import { UNPUSHED_SOURCE } from "../../../src/pipeline/handlers/reviewAtHead.js";
import {
  DECIDED_CONDITIONS,
  NOT_AVAILABLE,
  NOT_RUN,
  standing,
  undecidedConditions,
} from "../../../src/pipeline/handlers/shadowGate.js";
import { NO_HOST_RULES, UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import type { HostRules } from "../../../src/pipeline/gate/index.js";
import { rateLimited, readable, unreadable } from "../../../src/pipeline/types.js";
import type { AnyPredicate } from "../../../src/pipeline/gate/evaluate.js";
import { BOT } from "./harness.js";
import { answer } from "./support.js";
import type { ScriptedStep } from "./support.js";
import type { StageHarness } from "./stageHarness.js";
import { createStageHarness, PUSH_LEFT_OPEN } from "./stageHarness.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const DIFF = "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+round 1\n";
const COMMIT = "c1".repeat(20);
const MONA = { id: "u-mona", login: "mona" };

const REVIEW = (verdict: "pass" | "changes"): ScriptedStep =>
  answer((request) => ({
    ...{ verdict, head: request.headSha, summary: "Read it." },
    findings:
      verdict === "pass"
        ? []
        : [{ id: "F1", severity: "MAJOR", title: "Off by one", body: "See.", file: "src/a.ts" }],
  }));
const FIX: ScriptedStep = answer((request) => ({
  ...{ summary: "Repaired.", startHead: request.headSha, commits: [], evidence: [] },
  threadReplies: [],
  dispositions: [{ finding: "F1", kind: "fixed", sha: "a".repeat(40) }],
}));

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  run(payload?: Record<string, string>): Promise<{ reason?: string | undefined; queued: string[] }>;
  row(): Promise<StoredShadowDecision | null>;
  fact(kind: string, key: string, detail?: Record<string, string>): Promise<void>;
}

/** A pull request whose stored fix was reviewed and scanned, under a gate that requires everything. */
async function scene(
  change: (h: StageHarness) => void = () => undefined,
  verdict: "pass" | "changes" | null = "pass",
  own: Parameters<StageHarness["addOptedInPr"]>[0] = {},
): Promise<Scene> {
  const h = createStageHarness({ stages: { internal: "required", external: "required" } });
  h.mode = "shadow";
  h.gateConfig = {
    ...h.gateConfig,
    ...{ internalReview: "required", externalReview: "required", allowUnreviewed: false },
  };
  change(h);
  const pr = h.addOptedInPr(own);
  const key = h.threadKey(pr.ref);
  const fact = async (kind: string, name: string, detail = {}): Promise<void> => {
    await h.effects.reserve(key, kind, name);
    await h.effects.confirm(key, kind, name, { ...detail, shadow: true });
  };
  if (verdict !== null) {
    const at = { threadKey: key, headSha: COMMIT, source: UNPUSHED_SOURCE };
    await h.verdicts.record({ ...at, verdict, cycle: 1, detail: { shadow: true, ...ON_MAIN } });
  }
  await fact("fix-shadowed", pr.headSha, { commit: COMMIT });
  await fact("shadow-scan", COMMIT, { outcome: "clean" });
  return {
    ...{ h, pr, key, fact },
    run: async (payload = { headSha: pr.headSha, unpushedSha: COMMIT }) => {
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      const { job, queued } = await h.run(h.jobFor("run.merge", pr.ref, payload, "unpushed"));
      return { reason: job.outcome?.reason, queued: queued.map(({ kind }) => kind) };
    },
    row: () => h.shadowDecisions.read(key, pr.headSha),
  };
}

/** The code host's rules about the merge, read whole; Hail pushed the head. */
function rules(
  over: Partial<RulesLeftToHost>,
  approvals = 0,
  asked: Partial<MergeTerms> = {},
): HostRules {
  const terms = {
    ...{ approvals, extraForBotAuthor: false, codeOwners: false },
    ...{ methods: null, queue: false, signed: false, ...asked },
  };
  return {
    ...{ state: "read", hidden: null, lastPusher: { ok: true, value: BOT }, unsigned: null },
    sources: [{ ...{ rules: [], terms, mayBypass: null, confirmable: true }, ...over }],
  };
}

const OPEN = [
  { condition: "external-review", reason: NOT_AVAILABLE, names: [] },
  { condition: "vulns-within-policy", reason: NOT_RUN },
  { condition: "lost-base-changes", reason: NOT_RUN },
  { condition: "checks-green", reason: NOT_AVAILABLE },
];

describe("the gate at a commit that was not pushed", () => {
  it("would merge if: names each fact that cannot exist, the commit and the review it used", async () => {
    const s = await scene();
    const ended = await s.run();
    assert.deepEqual(ended, { reason: "shadow-decided", queued: [] }, "nothing follows");
    const at = { host: s.h.deps.forges.get("main"), repo: s.pr.ref.repo };
    assert.equal(await finishedAt(s.h.deps, at, s.key, s.pr.headSha), true);
    const row = await s.row();
    assert.equal(row?.outcome, "would-merge-if");
    assert.deepEqual(row.onlyIf, OPEN);
    assert.deepEqual([row.because, row.external, row.notice], [[], null, null]);
    assert.deepEqual(row.review, { source: UNPUSHED_SOURCE, commit: COMMIT, verdict: "pass" });
    assert.deepEqual([row.headSha, row.commitSha], [s.pr.headSha, COMMIT]);
    assert.deepEqual(s.h.host.writes(), []);
    await s.run();
    const logged = s.h.events().filter((name) => name === "shadow.gate-decided");
    assert.equal(logged.length, 1, "the same decision is said once");
  });

  it("is never told by green facts of the pushed head", async () => {
    const s = await scene((h) => {
      h.world.checks = "green";
      h.world.vulnerabilities = "clean";
    });
    await s.h.verdicts.record({
      ...{ threadKey: s.key, headSha: s.pr.headSha, source: "internal" },
      ...{ verdict: "pass", cycle: 1, detail: ON_MAIN },
    });
    await s.run();
    assert.deepEqual((await s.row())?.onlyIf, OPEN);
  });

  it("would not merge: every reason, with the notice that was not posted", async () => {
    const s = await scene((h) => (h.world.budgetStopped = true));
    await s.h.holds.place(s.key, "comment:1", "wait", MONA);
    s.h.host.addThread(s.pr.ref, { author: "second-reader", body: "Leaks." });
    await s.run();
    const row = await s.row();
    assert.equal(row?.outcome, "would-not-merge");
    const reasons = row.because.map(({ reason }) => reason);
    assert.deepEqual(reasons, ["hold", "budget-exhausted", "threads-unresolved"]);
    assert.deepEqual(row.onlyIf, OPEN, "what is missing stands beside it");
    assert.deepEqual([row.notice?.posted, row.notice?.reason], [false, "hold"]);
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("a thread the fix would have resolved is counted apart; one for a person still refuses", async () => {
    const s = await scene();
    const own = s.h.host.addThread(s.pr.ref, { author: "hail-bot[bot]", body: "Stops early." });
    await s.fact("thread-would-resolve", `${COMMIT}:${own.id}`);
    await s.run();
    const row = await s.row();
    assert.deepEqual([row?.outcome, row?.resolvedByFix], ["would-merge-if", 1]);

    s.h.host.addThread(s.pr.ref, { author: "mona", body: "Please explain." });
    await s.run();
    const refused = await s.row();
    assert.equal(refused?.outcome, "would-not-merge");
    assert.equal(refused.because[0]?.reason, "threads-unresolved");
    assert.equal(refused.resolvedByFix, 1);
  });

  it("a thread that the fix of another chain answered does not count", async () => {
    const s = await scene();
    const own = s.h.host.addThread(s.pr.ref, { author: "hail-bot[bot]", body: "Stops early." });
    await s.fact("thread-would-resolve", `${"d2".repeat(20)}:${own.id}`);
    await s.run();
    const row = await s.row();
    assert.deepEqual([row?.outcome, row?.resolvedByFix], ["would-not-merge", 0]);
  });

  it("a fix measured on the pushed head answers its thread only when this commit has a review", async () => {
    for (const reviewed of [true, false]) {
      const s = await scene((h) => {
        const need = reviewed ? "required" : "off";
        const reviews = { internalReview: need, externalReview: need } as const;
        h.gateConfig = { ...h.gateConfig, ...reviews, allowUnreviewed: !reviewed };
      });
      const body = `Fixed in ${"b".repeat(40)}. Test: test/a.test.ts`;
      const { id } = s.h.host.addThread(s.pr.ref, {
        resolved: true,
        replies: [{ author: BOT, body, published: true }],
      });
      await s.fact("fix-verified", `${id}:${"b".repeat(40)}`, {
        ...{ commit: "b".repeat(40), test: "test/a.test.ts", head: s.pr.headSha },
      });
      await s.run();
      const reasons = (await s.row())?.because.map(({ reason }) => reason);
      assert.deepEqual(
        reasons,
        reviewed ? [] : ["threads-unanswered"],
        "a later commit may undo it",
      );
    }
  });

  it("findings a person's instruction covers count as passed, and the record says why", async () => {
    const s = await scene(undefined, "changes");
    await s.run();
    assert.equal((await s.row())?.because[0]?.reason, "review-changes");
    await s.fact("shadow-accepted", COMMIT);
    await s.run();
    const row = await s.row();
    assert.equal(row?.outcome, "would-merge-if");
    assert.equal(row.review?.source, "decline");
  });

  it("the secret scan of the whole change: found, not run, and found in a pushed commit", async () => {
    const found = await scene();
    await found.fact("shadow-scan", COMMIT, { outcome: "blocked" });
    await found.run();
    assert.equal((await found.row())?.because[0]?.reason, "secrets-found");

    const pushed = await scene((h) => (h.world.secrets = "blocked"));
    await pushed.run();
    assert.equal((await pushed.row())?.because[0]?.reason, "secrets-found");

    const none = await scene();
    await none.fact("shadow-scan", COMMIT, { outcome: "" });
    await none.run();
    const row = await none.row();
    assert.equal(row?.outcome, "would-merge-if");
    assert.ok(row.onlyIf.some((o) => o.condition === "secrets-clean" && o.reason === NOT_RUN));
  });

  it("the operator's stop is a no; a mode in which a person merges is an if", async () => {
    const stopped = await scene((h) => (h.world.killSwitch = true));
    await stopped.run();
    const row = await stopped.row();
    assert.equal(row?.outcome, "would-not-merge");
    assert.equal(row.notice?.reason, "kill-switch");
    const manual = await scene((h) => (h.mergeConfig = { ...h.mergeConfig, mode: "manual" }));
    await manual.run();
    const last = (await manual.row())?.onlyIf.at(-1);
    assert.deepEqual(last, { condition: "merge-mode", reason: "manual" });
  });

  it("a read that fails for the moment is no decision: undecided, and the job comes back", async () => {
    for (const read of ["prs.mergeability", "threads.list", "reviews.approvals"] as const) {
      for (const kind of ["transient", "forbidden"] as const) {
        const s = await scene();
        s.h.host.fail(read, kind, { times: 1 });
        const { queued } = await s.run();
        assert.deepEqual(queued, ["run.merge"], `${read} ${kind}`);
        assert.equal((await s.row())?.outcome, "undecided", `${read} ${kind}`);
        await s.run();
        assert.equal((await s.row())?.outcome, "would-merge-if", `${read} ${kind}`);
      }
    }
  });

  it("a command nobody handled yet is no decision: its job is queued, and this one comes back", async () => {
    const s = await scene();
    s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:retry");
    assert.deepEqual(await s.run(), { reason: "new-comments", queued: ["run.merge", "comment"] });
    assert.equal(await s.row(), null);
    s.h.clock.advance(61 * 60_000);
    await s.run();
    assert.equal((await s.row())?.outcome, "undecided", "it does not come back for ever");
  });

  it("asks again in minutes, not seconds, about an off whose author's role cannot be read", async () => {
    const maintains = { admin: "maintainer", maintain: "maintainer" } as const;
    const rest = { write: "none", triage: "none", read: "none", none: "none" } as const;
    const s = await scene((h) => {
      assert.ok(h.settings);
      const { authz } = h.settings;
      const sources = { ...authz.sources, forgePermission: { ...maintains, ...rest } };
      h.settings = { ...h.settings, authz: { ...authz, sources } };
      h.permissions.failWith = new Error("no answer");
    });
    const eve = { id: "u-eve", login: "eve" };
    s.h.host.addComment({ kind: "pr", ...s.pr.ref }, eve, "bot:off");
    const ended = await s.run();
    assert.deepEqual(ended, { reason: "command-role-unread", queued: ["run.merge", "comment"] });
    const [again] = await s.h.store.list({
      threadKey: s.key,
      kinds: ["run.merge"],
      states: ["queued"],
    });
    assert.equal(again?.availableAt.getTime(), s.h.clock.now().getTime() + 5 * 60_000);
  });

  it("a head that moved or a repository that went live leaves the commit behind", async () => {
    const moved = await scene();
    moved.h.host.pushHead(moved.pr.ref);
    const left = await moved.run();
    assert.deepEqual(left, { reason: "unpushed-left", queued: ["run.internal-review"] });
    const live = await scene();
    live.h.mode = "live";
    assert.equal((await live.run()).reason, "unpushed-left");
    for (const s of [moved, live]) assert.equal(s.h.shadowDecisions.rows.size, 0);
  });

  it("without consent there is no row; a commit nobody can name ends in one notice", async () => {
    const s = await scene();
    s.h.host.editPr(s.pr.ref, { labels: [] }, { ...MONA });
    assert.deepEqual(await s.run(), { reason: "no-consent", queued: [] });
    assert.equal(await s.row(), null);
    const broken = await scene();
    const ended = await broken.run({ headSha: broken.pr.headSha, unpushedSha: "not a commit" });
    assert.deepEqual(ended, { reason: "shadow-commit-gone", queued: ["run.notice"] });
  });

  it("a commit without a review is sent to its review, not judged", async () => {
    const s = await scene(undefined, null);
    assert.deepEqual(await s.run(), {
      reason: "no-verdict-at-head",
      queued: ["run.internal-review"],
    });
    assert.equal(await s.row(), null);
  });

  it("an optional rule that reads the files of the head is open, not failed", async () => {
    const rule: AnyPredicate = {
      ...{ id: "files-rule", inputs: [], onUnreadable: "wait", onFail: "refuse" },
      recheckAtMerge: true,
      check: () => ({
        ...{ predicate: "files-rule", reason: "files-unread", message: "Unread.", stop: "wait" },
      }),
    };
    const s = await scene((h) => (h.predicates = [...UNIVERSAL_PREDICATES, rule]));
    await s.run();
    const facts = s.h.ruleFacts.at(-1);
    assert.deepEqual([facts?.head, facts?.files.ok], [COMMIT, false]);
    const last = (await s.row())?.onlyIf.at(-1);
    assert.deepEqual(last, { condition: "files-rule", reason: NOT_AVAILABLE });
  });

  it("a condition added to the gate later is decided about here, and until then never passes", () => {
    const ids = UNIVERSAL_PREDICATES.map(({ id }) => id);
    assert.deepEqual([...DECIDED_CONDITIONS].sort(), [...ids].sort(), "decide about it in factsAt");
    const later = [...ids, "a-later-rule"];
    const open = undecidedConditions([], later);
    assert.deepEqual(
      open.map(({ predicate, reason, stop }) => [predicate, reason, stop]),
      [["a-later-rule", NOT_AVAILABLE, "park"]],
    );
    const refusal = {
      predicate: "a-later-rule",
      reason: "no",
      message: "No.",
      stop: "refuse" as const,
    };
    assert.deepEqual(undecidedConditions([refusal], later), [], "it is named once");
    assert.equal(standing(refusal, new Map()).stop, "refuse");
  });

  it("each condition that is decided about here is named when it is not met", async () => {
    // How each listed condition fails. One without a line here has not been shown to be seen.
    const unmet: Readonly<Record<string, () => Promise<Scene>>> = {
      "trusted-author": () => scene(undefined, "pass", { author: "stranger" }),
      consent: async () => {
        const s = await scene();
        s.h.host.editPr(s.pr.ref, { labels: [] }, { ...MONA });
        return s;
      },
      open: () => scene(undefined, "pass", { state: "closed" }),
      hold: async () => {
        const s = await scene();
        await s.h.holds.place(s.key, "comment:1", "wait", MONA);
        return s;
      },
      "human-review": async () => {
        const s = await scene();
        s.h.host.addReview(s.pr.ref, { author: "mona", state: "changes_requested" });
        return s;
      },
      "review-policy": () =>
        scene((h) => {
          const off = { internalReview: "off", externalReview: "off" } as const;
          h.gateConfig = { ...h.gateConfig, ...off, allowUnreviewed: false };
        }),
      "approval-at-head": () => scene(undefined, "changes"),
      "external-review": () => scene(),
      "threads-resolved": async () => {
        const s = await scene();
        s.h.host.addThread(s.pr.ref, { author: "mona", body: "Please explain." });
        return s;
      },
      "pending-instruction": async () => {
        const s = await scene();
        await s.h.store.enqueue(s.h.jobFor("run.fixer", s.pr.ref));
        return s;
      },
      "checks-green": () => scene(),
      "secrets-clean": () => scene((h) => (h.world.secrets = "blocked")),
      "vulns-within-policy": () => scene(),
      "lost-base-changes": () => scene(),
      mergeable: async () => {
        const s = await scene();
        s.h.host.setMergeability(s.pr.ref, { conflicts: "conflicting" });
        return s;
      },
      budget: () => scene((h) => (h.world.budgetStopped = true)),
      "base-branch": async () => {
        const s = await scene();
        s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
        // The review on `main` does not count here, so the commit has one on this branch too.
        await s.h.verdicts.record({
          ...{ threadKey: s.key, headSha: COMMIT, source: UNPUSHED_SOURCE },
          ...{ verdict: "pass", cycle: 1 },
          detail: { shadow: true, base: { branch: "release", diff: null, tip: null } },
        });
        return s;
      },
      "host-rules": () => scene((h) => (h.world.hostRules = rules({ rules: ["merge_queue"] }))),
    };
    for (const condition of DECIDED_CONDITIONS) {
      const make = unmet[condition];
      assert.ok(make, `show that ${condition} is seen when it is not met`);
      const s = await make();
      const { reason } = await s.run();
      const row = await s.row();
      if (["trusted-author", "consent", "open"].includes(condition)) {
        assert.notEqual(reason, "shadow-decided", condition);
        assert.equal(row, null, `${condition} ends the job before the gate`);
        continue;
      }
      const named = [...(row?.because ?? []), ...(row?.onlyIf ?? [])].map((o) => o.condition);
      assert.ok(named.includes(condition), `${condition}: ${named.join(", ")}`);
    }
  });

  describe("the code host's rules about the merge", () => {
    /** The pushed head has its approval; both ways in which the facts of the checks reach the gate. */
    const approved = async (
      hostRules: HostRules,
      checksReason: string | null,
    ): Promise<StoredShadowDecision | null> => {
      const s = await scene((h) => {
        Object.assign(h.world, { hostRules, checksReason });
        h.world.checks = checksReason === null ? "green" : "missing";
      });
      const author = { login: "carol", id: "u-carol", isBot: false };
      s.h.host.addReview(s.pr.ref, { author, state: "approved", commit: s.pr.headSha });
      await s.run();
      assert.deepEqual(s.h.host.writes(), []);
      return s.row();
    };
    const ways = [null, "no-checks-configured"] as const;

    it("needs its approvals after the push, whoever approved the pushed head", async () => {
      for (const reason of ways) {
        for (const mayBypass of [false, null]) {
          const row = await approved(rules({ mayBypass }, 1), reason);
          const found = row?.onlyIf.filter(({ condition }) => condition === "host-rules");
          assert.deepEqual(
            found,
            [{ condition: "host-rules", reason: "approvals-after-push" }],
            `${String(reason)}, may bypass: ${String(mayBypass)}`,
          );
          if (reason === null) assert.equal(row?.outcome, "would-merge-if");
        }
      }
    });

    it("refuses what a live gate refuses, and says nothing without rules", async () => {
      for (const reason of ways) {
        const row = await approved(rules({ rules: ["merge_queue"] }, 1), reason);
        assert.equal(row?.outcome, "would-not-merge");
        assert.ok(row.because.some((found) => found.reason === "host-rules-bypass"));
        assert.ok(!row.onlyIf.some(({ condition }) => condition === "host-rules"));
        const free = await approved(NO_HOST_RULES, reason);
        const all = [...(free?.because ?? []), ...(free?.onlyIf ?? [])];
        assert.ok(!all.some(({ condition }) => condition === "host-rules"));
      }
    });

    it("leave the right to push open where nobody can know it", async () => {
      const row = await approved(PUSH_LEFT_OPEN, null);
      assert.equal(row?.outcome, "would-merge-if");
      const found = row.onlyIf.filter(({ condition }) => condition === "host-rules");
      assert.deepEqual(found, [{ condition: "host-rules", reason: "push-permission-unknown" }]);
    });

    it("count the stored commit as unsigned, whatever is known of the pushed ones", async () => {
      for (const mayBypass of [false, null]) {
        const asked = rules({ mayBypass }, 1, { signed: true });
        assert.equal(asked.state, "read");
        for (const unsigned of [readable([]), unreadable()]) {
          const row = await approved({ ...asked, unsigned }, null);
          assert.equal(row?.outcome, "would-not-merge");
          const [found] = row.because;
          assert.deepEqual(found, { condition: "host-rules", reason: "commits-not-signed" });
          assert.match(row.notice?.why ?? "", /c1c1c1c\./u, "the stored commit is named");
        }
      }
    });

    it("refuse a merge method and a missing queue as they do live", async () => {
      for (const [asked, reason] of [
        [{ methods: ["rebase"] }, "merge-method-not-allowed"],
        [{ queue: true }, "merge-queue-required"],
      ] as const) {
        const row = await approved(rules({ mayBypass: false }, 1, asked), null);
        assert.deepEqual(row?.because, [{ condition: "host-rules", reason }]);
      }
    });

    it("that stay hidden refuse, also when the pushed head has a failed check", async () => {
      const hidden = [{ rules: "rulesets", permission: "Metadata: read" }];
      const s = await scene((h) => {
        Object.assign(h.world, { checks: "red", hostRules: { ...NO_HOST_RULES, hidden } });
      });
      await s.run();
      const row = await s.row();
      assert.deepEqual(row?.because, [{ condition: "host-rules", reason: "required-unread" }]);
    });

    it("that could not be read are no decision", async () => {
      const s = await scene((h) => (h.world.hostRules = { state: "unread", cause: unreadable() }));
      assert.deepEqual((await s.run()).queued, ["run.merge"], "the job comes back");
      const row = await s.row();
      assert.equal(row?.outcome, "undecided");
      assert.deepEqual(row.because, [{ condition: "host-rules", reason: "unreadable" }]);
      const cause = rateLimited(new Date(s.h.clock.now().getTime() + 60_000));
      s.h.world.hostRules = { state: "unread", cause };
      assert.deepEqual((await s.run()).queued, ["run.merge"]);
      const limited = [{ condition: "facts", reason: "rate-limited" }];
      assert.deepEqual((await s.row())?.because, limited, "it comes back when the limit ends");
    });
  });

  it("a refusal that rests on a rule and not on the commit is never shown as an open condition", async () => {
    // The configuration names no producer; the bot account may bypass rules Hail cannot read.
    for (const reason of ["required-unbound", "required-unread"]) {
      const s = await scene((h) => {
        h.world.checks = "missing";
        h.world.checksReason = reason;
      });
      await s.run();
      const row = await s.row();
      assert.equal(row?.outcome, "would-not-merge", reason);
      assert.deepEqual(row.because, [{ condition: "checks-green", reason }]);
      assert.ok(!row.onlyIf.some(({ condition }) => condition === "checks-green"), reason);
      assert.equal(row.notice?.reason, reason);
      assert.deepEqual(s.h.host.writes(), []);
    }
  });

  it("no universal condition whose fact is missing can pass or refuse in silence", () => {
    for (const { id: predicate } of UNIVERSAL_PREDICATES) {
      const blocker = { predicate, reason: "unreadable", message: "Text.", stop: "wait" as const };
      assert.throws(() => standing(blocker, new Map()), /shadow gate/u, predicate);
      assert.equal(standing(blocker, new Map([[predicate, NOT_RUN]])).stop, "park");
    }
  });
});

describe("the whole chain of shadow mode over the job runner", () => {
  it("review, fix, review and the gate, with nothing written and one row at the end", async () => {
    const h = createStageHarness(
      {
        stages: { internal: "required", external: "off" },
        agent: { distinctFromFixer: "off" },
      },
      (own) => ({ verdicts: own.agent.verdicts }),
      (stage) => ({ "run.merge": () => gateHandler(stage()) }),
    );
    h.mode = "shadow";
    h.gateConfig = { ...h.gateConfig, internalReview: "required" };
    const pr = h.addOptedInPr({
      files: [{ path: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" }],
    });
    const key = h.threadKey(pr.ref);
    const files = [{ path: "src/a.ts", status: "modified" as const }];
    h.agent.unpushedCheckouts.commits.set(COMMIT, { files, diff: DIFF });
    h.agent.fixCheckouts.pushOutcome = { kind: "pushed", head: COMMIT, files: 1 };
    h.agent.agents.script(REVIEW("changes"), FIX, REVIEW("pass"));
    await h.store.enqueue(h.jobFor("run.internal-review", pr.ref, { headSha: pr.headSha }));
    const ran: string[] = [];
    for (;;) {
      const [job] = await h.store.list({ threadKey: key, states: ["queued"] });
      if (job === undefined) break;
      assert.ok(ran.length < 10, ran.join(" > "));
      const { kind, dedupeKey, payload } = job;
      const { job: ended } = await h.run({ kind, threadKey: key, dedupeKey, payload });
      ran.push(`${kind}:${ended.outcome?.reason ?? "none"}`);
    }
    assert.deepEqual(ran, [
      "run.internal-review:review-changes",
      "run.fixer:fix-shadowed",
      "run.internal-review:shadow-to-gate",
      "run.merge:shadow-decided",
    ]);
    const row = await h.shadowDecisions.read(key, pr.headSha);
    assert.deepEqual([row?.outcome, row?.commitSha], ["would-merge-if", COMMIT]);
    assert.ok(!row?.onlyIf.some(({ condition }) => condition === "secrets-clean"));
    assert.deepEqual(h.host.writes(), []);
  });
});
