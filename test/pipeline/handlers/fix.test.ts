import assert from "node:assert/strict";
import { test } from "node:test";

import { RunnersPausedError, TransientError } from "../../../src/core/types.js";
import type { JsonObject } from "../../../src/core/types.js";
import { DEFAULT_COMMAND_TAG_SET } from "../../../src/pipeline/handlers/deps.js";
import { isDone, markDone } from "../../../src/pipeline/handlers/effect.js";
import { renderNotice } from "../../../src/pipeline/notices.js";
import { WorkspaceTamperedError } from "../../../src/workspace/agentRepo.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import type { OwnCheck } from "../../../src/forge/types.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { externalFindingId } from "../../../src/pipeline/handlers/fixWork.js";
import { QUEUE_FAILURE_ELSEWHERE_EFFECT } from "../../../src/pipeline/handlers/queueElsewhere.js";
import {
  claimOfThread,
  leftOpenDetail,
  noChangeWhy,
  renderThreadReply,
  stillOpenFacts,
  storedLeftOpen,
} from "../../../src/pipeline/handlers/fixAfter.js";
import type { JudgedClaim } from "../../../src/pipeline/handlers/fixAfter.js";
import type { FixPushOutcome } from "../../../src/pipeline/handlers/fixPorts.js";
import type { NoncedRunRequest } from "../../../src/pipeline/handlers/ports.js";
import { diffHash } from "../../../src/pipeline/handlers/reviewedBase.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { fingerprintFinding } from "../../../src/pipeline/protocol/findingIdentity.js";
import type { Finding } from "../../../src/pipeline/types.js";
import { formatMarker } from "../../../src/util/markers.js";
import { sharedHead } from "../../../src/pipeline/handlers/sharedHead.js";
import { unpushedReviewJob } from "../../../src/pipeline/handlers/shadowLoop.js";
import { voidStops } from "../../../src/pipeline/handlers/startOver.js";
import { BOT, MONA } from "./harness.js";
import {
  THREAD,
  answer,
  fails,
  fakeRunner,
  followUpKinds,
  listReviewer,
  notices,
  world,
} from "./support.js";
import type { ScriptedStep, World, WorldOptions } from "./support.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const KIND = "run.fixer";
const COMMIT = "c".repeat(40);

interface FixSeed {
  readonly dispositions?: readonly unknown[];
  readonly threadReplies?: readonly unknown[];
  readonly startHead?: string;
}

/** A fix result that says it fixed F1 in one commit, starting from the run's head. */
function fixed(seed: FixSeed = {}): ScriptedStep {
  return answer((request: NoncedRunRequest) => ({
    summary: "Fixed the loop bound.",
    startHead: seed.startHead ?? request.headSha,
    commits: [COMMIT],
    dispositions: seed.dispositions ?? [
      {
        finding: "F1",
        kind: "fixed",
        sha: COMMIT,
        test: "test/widget.test.ts",
        testName: "counts",
      },
    ],
    evidence: [{ command: "pnpm test", outcome: "passed" }],
    threadReplies: seed.threadReplies ?? [],
  }));
}

/** F1 fixed, and each named review thread fixed under its own id. */
function withThreads(...threadIds: string[]): readonly unknown[] {
  return ["F1", ...threadIds].map((finding) => ({
    finding,
    kind: "fixed",
    sha: COMMIT,
    test: "test/widget.test.ts",
    testName: "counts",
  }));
}

/** The one trusted instruction line of the tests that decline a finding. */
const SPEC = "Spec: keep the loop bound as it is";

const noBlock: ScriptedStep = () => ({ finalMessage: "I fixed everything." });

const F1: Finding = {
  id: "F1",
  severity: "MAJOR",
  title: "Off by one",
  body: "The loop stops early.",
  file: "src/widget.ts",
  line: 2,
};

/** Records the internal verdict for the current head, as the review handler would. */
function recordVerdict(
  w: World,
  verdict: "pass" | "changes" = "changes",
  findings: readonly Finding[] = [F1],
): Promise<void> {
  return w.verdicts.record({
    threadKey: THREAD,
    headSha: w.head(),
    source: "internal",
    verdict,
    cycle: 1,
    detail: {
      ...verdictDetail("Problems found.", verdict === "changes" ? findings : [], false),
      ...ON_MAIN,
    },
  });
}

/** A world whose head already has an internal `changes` verdict, ready for the fixer. */
async function ready(
  options: WorldOptions & { readonly findings?: readonly Finding[] } = {},
): Promise<World> {
  const w = world(options);
  await recordVerdict(w, "changes", options.findings);
  return w;
}

function run(w: World, payload: JsonObject = {}) {
  return createFixHandler(w.deps)(w.context(KIND, payload));
}

test("a fix is committed, scanned and pushed by the host, then the thread goes back to review", async () => {
  const w = await ready();
  const before = w.head();
  w.agents.script(fixed());
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(followUpKinds(outcome), ["run.internal-review"]);
  assert.notEqual(w.head(), before);
  assert.equal(outcome.followUps?.[0]?.payload["headSha"], w.head());
  assert.deepEqual(
    w.fixCheckouts.calls,
    ["commitLeftovers", "pendingDiff", "push:send", "observeClaim"],
    "leftovers are committed and the diff is scanned before the push; claims are checked after",
  );
  assert.equal(w.agents.calls[0]?.request.profile, "workspace-write");
  assert.equal(w.fixCheckouts.released, 1);
  assert.equal(w.budget.settled.length, 1);
  const [summary] = w.posted();
  assert.match(summary ?? "", /Fix pushed as/u);
  assert.match(summary ?? "", /F1: claimed fixed, verified/u);
  // What the governor compares with a later review: fingerprints under the reviewed head, no prose.
  const claims = await w.effects.get(THREAD, "fix-claims", before);
  const { title, file, line } = F1;
  assert.deepEqual(claims?.detail, {
    claims: [
      {
        fingerprint: fingerprintFinding(
          {
            title,
            ...(file === undefined ? {} : { file }),
            ...(line === undefined ? {} : { line }),
          },
          "internal",
        ),
        claimed: "fixed",
        judged: "verified",
      },
    ],
  });
});

test("an unproven fix of the internal review leaves no thread open; the review of the new head decides", async () => {
  const w = await ready();
  w.fixCheckouts.observation = { shaOnBranch: true, testExists: true, run: { kind: "not-run" } };
  w.agents.script(fixed());
  const outcome = await run(w);

  assert.match(w.posted()[0] ?? "", /F1: claimed fixed, unproven/u);
  assert.deepEqual(followUpKinds(outcome), ["run.internal-review"], "and no notice to a person");
  assert.equal(outcome.followUps?.[0]?.payload["headSha"], w.head());
  assert.deepEqual(w.host.peekThreads(w.pr), []);
});

test("the fixer is handed the findings and the starting commit, as data and host values", async () => {
  const w = await ready();
  w.host.addThread(w.pr, { author: MONA, body: "Please rename this." });
  w.agents.script(fixed());
  await run(w);

  const prompt = w.agents.calls[0]?.request.prompt ?? "";
  const dataAt = prompt.indexOf("## Data");
  assert.ok(prompt.indexOf("Off by one") > dataAt);
  assert.ok(prompt.indexOf("Please rename this.") > dataAt);
  assert.match(prompt, /- startHead: [0-9a-f]{40}/u);
  assert.match(prompt, /HAIL-RESULT-BEGIN nonce-000000000001/u);
});

test("without consent the fixer does not run", async () => {
  const w = await ready();
  w.revokeConsent();
  const outcome = await run(w);
  assert.equal(outcome.reason, "no-consent");
  assert.equal(w.agents.calls.length, 0);
  assert.equal(w.fixCheckouts.acquired.length, 0);
});

test("consent revoked during the run: nothing is pushed and nothing is posted", async () => {
  const w = await ready();
  w.agents.script((runner, request) => {
    w.revokeConsent();
    return fixed()(runner, request);
  });
  const outcome = await run(w);

  assert.equal(outcome.reason, "no-consent");
  assert.ok(!w.fixCheckouts.calls.some((call) => call.startsWith("push")));
  assert.deepEqual(w.posted(), []);
  assert.deepEqual(outcome.followUps ?? [], []);
  assert.ok(w.fixCheckouts.calls.includes("preserve"), "the paid work is kept as a patch");
  assert.equal(w.fixCheckouts.released, 1);
});

test("a run whose process could not be ended: nothing is taken from its checkout", async () => {
  const w = await ready();
  w.agents.script(() => ({
    ...{ ok: false, failure: { class: "failed" }, finalMessage: "", processLeft: true },
  }));
  await run(w);

  assert.equal(w.agents.calls.length, 1);
  assert.deepEqual(w.fixCheckouts.calls, []);
  assert.equal(w.fixCheckouts.released, 1);
  assert.deepEqual(w.fixCheckouts.left, [true]);
  assert.equal(w.agents.calls[0]?.request.workspaceId, "res-1");
});

test("a run that throws with its process still there: nothing is taken from its checkout", async () => {
  const w = await ready();
  w.agents.script((_runner, request) => {
    request.onProcessLeft?.();
    return Promise.reject(new Error("host failure"));
  });
  await assert.rejects(run(w), /host failure/u);
  assert.deepEqual(w.fixCheckouts.calls, []);
  assert.deepEqual(w.fixCheckouts.left, [true]);
});

test("a head that moved during the run: nothing is pushed, the work is preserved, the thread is planned again", async () => {
  const w = await ready();
  w.agents.script((runner, request) => {
    w.host.pushHead(w.pr);
    return fixed()(runner, request);
  });
  const outcome = await run(w);

  assert.equal(outcome.kind, "superseded");
  assert.equal(outcome.reason, "head-moved");
  assert.ok(!w.fixCheckouts.calls.some((call) => call.startsWith("push")));
  assert.ok(w.fixCheckouts.calls.includes("preserve"));
  assert.deepEqual(followUpKinds(outcome), ["run.internal-review"]);
  assert.equal(outcome.followUps?.[0]?.payload["headSha"], w.head());
  assert.equal(notices(outcome).length, 0);
});

test("a secret in the fix diff refuses the push with exactly one notice and no value", async () => {
  const w = await ready();
  w.fixCheckouts.diff =
    "diff --git a/.env b/.env\nnew file mode 100644\n--- /dev/null\n+++ b/.env\n@@ -0,0 +1 @@\n+WIDGET_MODE=fast\n";
  w.agents.script(fixed());
  const outcome = await run(w);

  assert.ok(
    !w.fixCheckouts.calls.some((call) => call.startsWith("push")),
    "nothing leaves the host",
  );
  assert.ok(!w.fixCheckouts.calls.includes("preserve"), "commits holding a secret are not stored");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  const [notice] = notices(outcome);
  assert.equal(notice?.["notice"], "fix-rejected");
  assert.equal(notice?.["reason"], "secrets-in-commit");
  const why = notice?.["detail"];
  assert.ok(typeof why === "string");
  assert.match(why, /\.env/u);
  assert.doesNotMatch(why, /WIDGET_MODE|fast/u);
  assert.deepEqual(w.posted(), []);
});

test("every push outcome is answered", async (t) => {
  const cases: readonly {
    readonly name: string;
    readonly push: FixPushOutcome;
    readonly kind: string;
    readonly reason: string;
    readonly next: readonly string[];
    readonly says?: string;
    readonly preserved: boolean;
  }[] = [
    {
      name: "nothing to push: the findings stay open and a human is told",
      push: { kind: "nothing-to-push", head: "a".repeat(40) },
      kind: "done",
      reason: "no-change",
      next: ["run.notice"],
      preserved: false,
    },
    {
      name: "refused by the push policy: one notice, the work is kept",
      push: { kind: "refused", violations: [{ rule: "protected-path", action: "needs-human" }] },
      kind: "done",
      reason: "push-refused",
      next: ["run.notice"],
      preserved: true,
    },
    {
      name: "refused for a secret literal: one notice, the work is not kept",
      push: { kind: "refused", violations: [{ rule: "secret-literal", action: "refuse" }] },
      kind: "done",
      reason: "push-refused",
      next: ["run.notice"],
      preserved: false,
    },
    {
      name: "refused as the default branch: one notice that says so, the work is kept",
      push: { kind: "refused", violations: [{ rule: "default-branch", action: "refuse" }] },
      kind: "done",
      reason: "push-refused",
      next: ["run.notice"],
      says: "is the default branch of the repository now",
      preserved: true,
    },
    {
      name: "refused by the code host for good: one notice that says why, the work is kept",
      push: { kind: "remote-refused", because: "workflow-files" },
      kind: "done",
      reason: "workflow-push-refused",
      next: ["run.notice"],
      preserved: true,
    },
    {
      name: "the code host found a secret in it: one notice, the work is not kept",
      push: { kind: "remote-refused", because: "secret-found" },
      kind: "done",
      reason: "secret-push-refused",
      next: ["run.notice"],
      preserved: false,
    },
    {
      name: "the remote head moved: no notice, planned again at the new head",
      push: { kind: "head-moved", remoteHead: "d".repeat(40) },
      kind: "superseded",
      reason: "head-moved",
      next: ["run.internal-review"],
      preserved: true,
    },
    {
      name: "a tampered workspace: one notice, nothing in it is read again",
      push: { kind: "tampered" },
      kind: "done",
      reason: "workspace-tampered",
      next: ["run.notice"],
      preserved: false,
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const w = await ready();
      w.fixCheckouts.pushOutcome = item.push;
      w.agents.script(fixed());
      const outcome = await run(w);
      assert.equal(outcome.kind, item.kind);
      assert.equal(outcome.reason, item.reason);
      assert.deepEqual(followUpKinds(outcome), item.next);
      assert.ok(JSON.stringify(outcome).includes(item.says ?? ""), item.says);
      assert.equal(w.fixCheckouts.calls.includes("preserve"), item.preserved);
      assert.deepEqual(w.posted(), [], "nothing is posted for a fix that was not pushed");
      if (item.push.kind === "remote-refused") {
        // Only "pushed" makes an agent an author: this one is recorded as what it was.
        const ended = w.effects.all().filter((row) => row.kind === "fix-push-outcome");
        assert.deepEqual(
          ended.map((row) => row.detail?.["outcome"]),
          ["remote-refused"],
        );
      }
      assert.equal(w.fixCheckouts.released, 1);
    });
  }
  await t.test("an unknown outcome is retried from a fresh read, never guessed", async () => {
    const w = await ready();
    w.fixCheckouts.pushOutcome = { kind: "unknown" };
    w.agents.script(fixed());
    await assert.rejects(run(w), TransientError);
    assert.equal(w.fixCheckouts.released, 1);
    assert.ok(!w.effects.all().some((row) => row.kind === "fix-push-outcome"));
    assert.deepEqual(w.posted(), []);
  });
});

test("a fix that touches the tests that judge it hands the findings to a person", async () => {
  const notice = async (rule: string): Promise<string> => {
    const w = await ready();
    w.fixCheckouts.pushOutcome = { kind: "refused", violations: [{ rule, action: "needs-human" }] };
    // The second is the one correction a changed test gets.
    w.agents.script(fixed(), fixed());
    const { followUps } = await run(w);
    const pushes = w.log.events.filter(({ name }) => name === "fix.push");
    assert.ok(pushes.length > 0);
    for (const { fields } of pushes) {
      assert.deepEqual(fields["rules"], [rule], "refusals can be counted by rule");
    }
    return JSON.stringify(followUps);
  };
  assert.match(await notice("harness-changed"), /harness-changed.*yours to settle/u);
  assert.match(await notice("test-expectation-changed"), /yours to settle/u);
  assert.doesNotMatch(await notice("protected-path"), /yours to settle/u);
});

test("a change of the base branch that was not found is named in the notice, a few files at most", async () => {
  const notice = async (paths: readonly (string | undefined)[]): Promise<string> => {
    const w = await ready();
    const rule = { rule: "base-change-lost", action: "needs-human" } as const;
    const violations = paths.map((path) =>
      path === undefined ? rule : { ...rule, basePath: path },
    );
    w.fixCheckouts.pushOutcome = { kind: "refused", violations };
    w.agents.script(fixed());
    return JSON.stringify((await run(w)).followUps);
  };
  assert.match(
    await notice(["src/a.ts", "src/b`c.ts"]),
    /could not find these changes of the base branch in the new commit: `src\/a\.ts`, `src\/b\?c\.ts`\./u,
  );
  assert.match(await notice(["1", "2", "3", "4", "5", "6", "7"]), /`5` and 2 more\./u);
  assert.match(await notice([undefined]), /could not check whether the new commit holds/u);
});

type Helper = NonNullable<
  Extract<FixPushOutcome, { kind: "refused" }>["violations"][number]["helper"]
>;

test("a refused helper is named with the reason, and a person is told what to do", async () => {
  const path = "src/routes/a`\n# b.ts";
  const by = { importedBy: "test/routes.test.ts" };
  const notice = async (helper: Helper) => {
    const w = await ready();
    const violation = { rule: "test-helper-changed", action: "needs-human" } as const;
    w.fixCheckouts.pushOutcome = { kind: "refused", violations: [{ ...violation, helper }] };
    w.agents.script(fixed());
    const text = JSON.stringify((await run(w)).followUps);
    assert.match(text, /`src\/routes\/a\?\?# b\.ts`.*`test-helper-changed`/u);
    return text;
  };
  const only = await notice({ path, basis: "only-tests", data: false, ...by });
  assert.match(only, /`test\/routes\.test\.ts` imports .* no product code uses it/u);
  assert.match(only, /`fix\.allow: \[test-helpers\]`/u);
  const data = await notice({ path, basis: "only-tests", data: true, ...by });
  assert.match(data, /may hold what a test expects.*`fix\.allow: \[harness-changes\]`/u);
  const unclear = await notice({ path, basis: "unclear", data: false, ...by });
  assert.match(unclear, /import in `test\/routes\.test\.ts` could not be resolved and may mean/u);
  assert.match(await notice({ path, basis: "limit", data: true }), /could not be determined/u);
});

test("after a push that did arrive, the next job finds no verdict at the new head and routes on", async () => {
  const w = await ready();
  w.agents.script(fixed());
  await run(w);
  const again = await run(w);

  assert.equal(again.reason, "no-verdict-at-head");
  assert.equal(w.agents.calls.length, 1, "the fixer is not run twice for one round");
  assert.deepEqual(followUpKinds(again), ["run.internal-review"]);
});

test("a result block missing twice re-runs once, then stops with one notice; nothing is pushed", async () => {
  const w = await ready();
  w.agents.script(noBlock, noBlock, noBlock, noBlock);
  const first = await run(w);
  assert.equal(first.reason, "fix-unusable-retry");
  assert.deepEqual(followUpKinds(first), [KIND]);
  assert.equal(w.agents.calls.length, 2, "one run and one repair turn");

  const second = await run(w);
  assert.deepEqual(followUpKinds(second), ["run.notice"]);
  assert.equal(notices(second)[0]?.["notice"], "fix-failed");

  const third = await run(w);
  assert.equal(w.agents.calls.length, 4, "the brake holds without another model call");
  assert.equal(notices(third).length, 1);
  assert.ok(!w.fixCheckouts.calls.some((call) => call.startsWith("push")));
  assert.ok(
    !w.fixCheckouts.calls.includes("commitLeftovers"),
    "no result: the host commits nothing",
  );
  assert.ok(w.fixCheckouts.calls.includes("preserve"));
});

test("a result that names another starting commit is not applied", async () => {
  const w = await ready();
  w.agents.script(fixed({ startHead: "e".repeat(40) }));
  const outcome = await run(w);
  assert.equal(outcome.reason, "fix-unusable-retry");
  assert.ok(!w.fixCheckouts.calls.some((call) => call.startsWith("push")));
});

test("a repair turn recovers a missing block", async () => {
  const w = await ready();
  w.agents.script(noBlock, fixed());
  const outcome = await run(w);
  assert.equal(outcome.reason, "fix-pushed");
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
});

test("an exhausted budget stops before any model call with one notice", async () => {
  const w = await ready();
  w.budget.refuse = true;
  const outcome = await run(w);
  assert.equal(w.agents.calls.length, 0);
  assert.equal(w.fixCheckouts.acquired.length, 0);
  assert.equal(notices(outcome)[0]?.["notice"], "budget-exhausted");
  assert.equal(notices(outcome).length, 1);
});

test("a runner that reports exhausted usage is left for the failover runner", async () => {
  const w = await ready({
    runners: [fakeRunner("alpha"), fakeRunner("beta")],
    roleRunners: ["alpha"],
    failover: ["beta"],
  });
  w.agents.script(fails("usage-exhausted"), fixed());
  const outcome = await run(w);
  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(
    w.agents.calls.map((call) => call.runner),
    ["alpha", "beta"],
  );
});

test("exhaustion with no failover pauses the job and keeps the work", async () => {
  const w = await ready();
  w.agents.script(fails("usage-exhausted"));
  await assert.rejects(run(w), RunnersPausedError);
  assert.ok(w.fixCheckouts.calls.includes("preserve"));
  assert.equal(w.fixCheckouts.released, 1);
});

test("a failing preserve never hides the job's own result", async () => {
  const w = await ready();
  w.fixCheckouts.preserveOutcome = new Error("disk full");
  w.fixCheckouts.pushOutcome = { kind: "head-moved", remoteHead: null };
  w.agents.script(fixed());
  const outcome = await run(w);
  assert.equal(outcome.reason, "head-moved");
  assert.deepEqual(outcome.followUps ?? [], []);
  assert.ok(w.log.names().includes("fix.preserve-failed"));
  assert.equal(w.fixCheckouts.released, 1);
});

test("the loop governor is asked before every fix round and can park it", async () => {
  const w = await ready();
  const head = w.head();
  w.agents.script(fixed());
  await run(w);
  const [start, push] = w.governor.questions;
  assert.deepEqual(
    start,
    { threadKey: THREAD, headSha: head, step: "fix" },
    "no counter is passed",
  );
  assert.deepEqual(
    [push?.headSha, push?.step, push?.push?.changedLines, push?.push?.pull.changedLines],
    [head, "fix", 10, 10],
    "the second question is about the push",
  );

  // The next review finds the same problem at the new head: the governor parks the second round.
  await recordVerdict(w);
  const until = new Date(w.clock.now().getTime() + 3_600_000);
  w.governor.next = {
    action: "park",
    reason: "no-progress",
    detail: "The finding came back.",
    until,
  };
  const parked = await run(w);
  assert.equal(w.governor.questions[2]?.headSha, w.head());
  assert.equal(w.agents.calls.length, 1, "a parked round calls no model");
  assert.equal(notices(parked).length, 1);
  assert.equal(notices(parked)[0]?.["notice"], "limit-parked", "a limit, not a failed fix");
  const waits = await w.waits();
  assert.equal(waits.length, 1);
  assert.equal(waits[0]?.expiresAt?.getTime(), until.getTime());
});

test("the fixer is told how many lines it may change, when the governor names a number", async () => {
  const w = await ready();
  w.agents.script(fixed());
  w.governor.next = { action: "continue", lineAllowance: 137 };
  await run(w);
  assert.match(w.agents.calls[0]?.request.prompt ?? "", /^- maxChangedLines: 137$/mu);

  const none = await ready();
  none.agents.script(fixed());
  await run(none);
  assert.doesNotMatch(none.agents.calls[0]?.request.prompt ?? "", /^- maxChangedLines/mu);
});

test("rules decide before the model is called", async (t) => {
  await t.test("a fork is never pushed to: one notice, no run", async () => {
    const w = await ready({ headIsFork: true });
    const outcome = await run(w);
    assert.equal(w.agents.calls.length, 0);
    assert.equal(notices(outcome)[0]?.["reason"], "fork-head");
    assert.equal(notices(outcome).length, 1);
  });
  await t.test("a branch others work from is never pushed to: one notice, no run", async () => {
    const list = { baseBranches: ["develop"], protectedBranches: ["release/*"] };
    for (const branch of ["main", "develop", "release/2.0"]) {
      const w = await ready({
        head: { branch, sha: "c".repeat(40), cloneUrl: "https://git.example.test/w.git" },
      });
      const { settings } = w.harness;
      assert.ok(settings !== null);
      w.harness.settings = { ...settings, namedBranches: list };
      const outcome = await run(w);
      assert.equal(w.agents.calls.length, 0, branch);
      assert.deepEqual(
        notices(outcome).map((notice) => notice["reason"]),
        ["shared-branch"],
        branch,
      );
    }
    // Asked again before the push: the base branch may have become the pull request's own.
    const later = await ready();
    later.agents.script((...asked) => {
      later.host.editPr(later.pr, { baseBranch: later.pull().headBranch });
      return fixed()(...asked);
    });
    assert.equal((await run(later)).reason, "shared-branch");
    assert.ok(!later.fixCheckouts.calls.some((call) => call.startsWith("push")));
    // And once more when the commits, already inspected, are about to leave.
    const last = await ready();
    last.agents.script(fixed());
    last.fixCheckouts.duringInspect = () => {
      last.host.editPr(last.pr, { baseBranch: last.pull().headBranch });
    };
    const before = last.head();
    assert.equal((await run(last)).reason, "shared-branch");
    assert.equal(last.head(), before);
    const { host, pr, harness } = await ready();
    assert.ok(harness.settings !== null);
    const scope = { host, repo: pr.repo, settings: harness.settings };
    const release = { headBranch: "main", baseBranch: "production" };
    assert.match((await sharedHead(scope, release)) ?? "", /the default branch of the repository/u);
    const unknown = await ready();
    unknown.host.fail("repo.defaultBranch", "transient");
    await assert.rejects(run(unknown));
    assert.equal(unknown.agents.calls.length, 0);
  });
  await t.test("size findings are not fixable: no run, no second notice", async () => {
    const w = await ready({
      findings: [
        { id: "F1", severity: "BLOCKER", title: "Too large", body: "Split it.", category: "size" },
      ],
    });
    const outcome = await run(w);
    assert.equal(outcome.reason, "nothing-to-fix");
    assert.equal(w.agents.calls.length, 0);
    assert.deepEqual(outcome.followUps ?? [], []);
  });
  await t.test("a size finding beside a fixable one is left out of the prompt", async () => {
    const w = await ready({
      findings: [
        { id: "F1", severity: "BLOCKER", title: "Too large", body: "Split it.", category: "size" },
        { id: "F2", severity: "MAJOR", title: "Off by one", body: "Stops early." },
      ],
    });
    w.agents.script(fixed({ dispositions: [{ finding: "F2", kind: "fixed", sha: COMMIT }] }));
    await run(w);
    const prompt = w.agents.calls[0]?.request.prompt ?? "";
    assert.match(prompt, /Off by one/u);
    assert.doesNotMatch(prompt, /Too large/u);
  });
  await t.test("a head that passed has nothing to fix and moves on", async () => {
    const w = world();
    await recordVerdict(w, "pass");
    const outcome = await run(w);
    assert.equal(w.agents.calls.length, 0);
    assert.deepEqual(followUpKinds(outcome), ["run.external-review"]);
  });
});

test("a second round at a head that did not move keeps a record of its own", async () => {
  const w = await ready();
  const head = w.head();
  const deferral = { finding: "F1", kind: "deferred", note: "Larger change.", tracking: "#12" };
  w.agents.script(...[1, 2].map(() => fixed({ dispositions: [deferral] })));
  const judged: unknown[] = [];
  for (const key of [head, `${head}:2`]) {
    w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
    await run(w, { askedIn: "comment-9" });
    const row = await w.effects.get(THREAD, "fix-claims", key);
    judged.push((row?.detail?.["claims"] as { judged: unknown }[] | undefined)?.[0]?.judged);
  }
  assert.equal(w.head(), head);
  assert.deepEqual(judged, ["deferred", "deferred"]);
});

test("a crash before the judgement was kept costs its round, not the record of the next", async () => {
  const w = await ready();
  const head = w.head();
  const deferral = { finding: "F1", kind: "deferred", note: "Larger change.", tracking: "#12" };
  // A commit is pushed only when an answer claims fixed, so the crash is that push.
  w.agents.script(fixed(), fixed({ dispositions: [deferral] }));
  w.fixCheckouts.onPushed = () => {
    throw new Error("the worker was killed");
  };
  await assert.rejects(run(w), /killed/u);
  assert.equal(await w.effects.get(THREAD, "fix-claims", head), null);

  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  await run(w);
  const row = await w.effects.get(THREAD, "fix-claims", `${head}:2`);
  const claims = row?.detail?.["claims"] as { judged: unknown }[] | undefined;
  assert.equal(claims?.[0]?.judged, "deferred", "under the number of its own round");
});

test("the record of a round names a finding the fixer left out, and no size finding", async () => {
  const w = await ready({
    findings: [
      { id: "F1", severity: "BLOCKER", title: "Too large", body: "Split it.", category: "size" },
      { id: "F2", severity: "MAJOR", title: "Off by one", body: "Stops early." },
      { id: "F3", severity: "MAJOR", title: "Never closed", body: "Leaks." },
    ],
  });
  const before = w.head();
  w.agents.script(fixed({ dispositions: [{ finding: "F2", kind: "fixed", sha: COMMIT }] }));
  await run(w);
  const row = await w.effects.get(THREAD, "fix-claims", before);
  const claims = row?.detail?.["claims"] as { claimed: unknown; judged: unknown }[];
  assert.deepEqual(
    claims.map(({ claimed, judged }) => [claimed, judged]),
    [
      // The claim names no test, so nothing proves it.
      ["fixed", "unproven"],
      [null, "unanswered"],
    ],
  );
});

test("after a fix the next job is the first enabled stage", async (t) => {
  const cases = [
    { internal: "required", external: "required", next: "run.internal-review" },
    { internal: "advisory", external: "off", next: "run.internal-review" },
  ] as const;
  for (const item of cases) {
    await t.test(`${item.internal}/${item.external}`, async () => {
      const stages = { internal: item.internal, external: item.external };
      const w = await ready({ stages, advisoryFindings: "fix" });
      w.agents.script(fixed());
      assert.deepEqual(followUpKinds(await run(w)), [item.next]);
    });
  }
  await t.test(
    "with internal review off, an unreviewed head goes to the next enabled stage",
    async () => {
      const both = world({ stages: { internal: "off", external: "off" } });
      assert.deepEqual(followUpKinds(await run(both)), ["run.merge"]);
      const external = world({ stages: { internal: "off", external: "advisory" } });
      assert.deepEqual(followUpKinds(await run(external)), ["run.external-review"]);
      assert.equal(both.agents.calls.length + external.agents.calls.length, 0);
    },
  );
});

test("threads are answered by the host and resolved only on verified claims", async (t) => {
  const reply = (threadId: string) => [{ threadId, body: "Renamed. @bob bot:fix", resolves: true }];

  await t.test(
    "verified claim: the reply is posted, guarded, and the thread resolved",
    async () => {
      const w = await ready();
      const thread = w.host.addThread(w.pr, { author: MONA });
      w.agents.script(
        fixed({ dispositions: withThreads(thread.id), threadReplies: reply(thread.id) }),
      );
      const outcome = await run(w);
      const [after] = w.host.peekThreads(w.pr);
      assert.equal(after?.resolved, true);
      assert.equal(after?.replies.length, 1);
      assert.doesNotMatch(after?.replies[0]?.body ?? "", /@bob/u);
      assert.match(outcome.summary, /1 thread\(s\) resolved/u);
    },
  );

  await t.test(
    "a claim that does not hold: the reply is posted, the thread stays open",
    async () => {
      const w = await ready();
      const thread = w.host.addThread(w.pr, { author: MONA });
      w.fixCheckouts.observation = {
        shaOnBranch: true,
        testExists: true,
        run: { kind: "failed", testsRun: 2 },
      };
      w.agents.script(
        fixed({ dispositions: withThreads(thread.id), threadReplies: reply(thread.id) }),
      );
      await run(w);
      const [after] = w.host.peekThreads(w.pr);
      assert.equal(after?.resolved, false);
      assert.equal(after?.replies.length, 1);
      assert.match(w.posted()[0] ?? "", /F1: claimed fixed, refuted \(test-failed\)/u);
    },
  );

  await t.test("a claim the host could not measure is not verified", async () => {
    const w = await ready();
    const thread = w.host.addThread(w.pr, { author: MONA });
    w.fixCheckouts.observation = new Error("the test runner did not start");
    w.agents.script(
      fixed({ dispositions: withThreads(thread.id), threadReplies: reply(thread.id) }),
    );
    await run(w);
    assert.equal(w.host.peekThreads(w.pr)[0]?.resolved, false);
  });

  await t.test("a thread the host may not resolve stays open", async () => {
    const w = await ready();
    listReviewer(w, "u-ext");
    const thread = w.host.addThread(w.pr, { author: { login: "external-reviewer", id: "u-ext" } });
    await w.verdicts.record({
      ...{ threadKey: THREAD, headSha: w.head(), source: "second-reader", verdict: "changes" },
      ...{ cycle: 0, detail: { findings: [{ source: "thread", id: thread.id }] } },
    });
    w.agents.script(
      fixed({ dispositions: withThreads(thread.id), threadReplies: reply(thread.id) }),
    );
    await run(w);
    const [after] = w.host.peekThreads(w.pr);
    assert.equal(after?.resolved, false);
    assert.equal(after?.replies.length, 1);
  });

  await t.test("a decline without a trusted instruction closes nothing", async () => {
    const w = await ready();
    const thread = w.host.addThread(w.pr, { author: MONA });
    const [f1] = withThreads();
    w.agents.script(
      fixed({
        dispositions: [
          f1,
          { finding: thread.id, kind: "declined", reason: "By design.", specRef: "S-1" },
        ],
        threadReplies: reply(thread.id),
      }),
    );
    await run(w);
    assert.equal(w.host.peekThreads(w.pr)[0]?.resolved, false);
    assert.match(w.posted()[0] ?? "", /claimed declined, rejected/u);
  });

  await t.test("a reply to a thread that does not exist is dropped", async () => {
    const w = await ready();
    w.agents.script(fixed({ threadReplies: reply("thread-999") }));
    const outcome = await run(w);
    assert.equal(outcome.reason, "fix-pushed");
    assert.ok(w.log.names().includes("fix.reply.dropped"));
  });

  await t.test(
    "consent withdrawn after the push: no reply, no summary, nothing queued",
    async () => {
      const w = await ready();
      const thread = w.host.addThread(w.pr, { author: MONA });
      w.fixCheckouts.onPushed = (head) => {
        w.host.pushHead(w.pr, head);
        w.revokeConsent();
      };
      w.agents.script(
        fixed({ dispositions: withThreads(thread.id), threadReplies: reply(thread.id) }),
      );
      const outcome = await run(w);
      assert.equal(outcome.reason, "no-consent");
      assert.equal(w.host.peekThreads(w.pr)[0]?.replies.length, 0);
      assert.deepEqual(w.posted(), []);
    },
  );
});

test("a thread rests on the disposition that names it and on no other", () => {
  const claim = (finding: string): JudgedClaim => ({
    finding,
    claimed: "fixed",
    judgement: "verified",
  });
  const judged = [claim("F1"), claim("thread-1")];
  assert.equal(claimOfThread("thread-1", ["F1"], judged)?.finding, "thread-1");
  assert.equal(claimOfThread("thread-2", ["F1"], judged), null);
  assert.equal(claimOfThread("F1", ["F1"], judged), null, "an id a finding shares is ambiguous");
});

test("a fix of a nearby finding never resolves an unrelated thread", async () => {
  const w = await ready();
  // Both threads sit on F1's own line; only one of them is named by a disposition.
  const named = w.host.addThread(w.pr, { author: MONA, path: "src/widget.ts", line: 2 });
  const nearby = w.host.addThread(w.pr, { author: MONA, path: "src/widget.ts", line: 2 });
  const farAway = w.host.addThread(w.pr, { author: MONA, path: "docs/guide.md", line: 90 });
  const untested = w.host.addThread(w.pr, { author: MONA, path: "docs/guide.md", line: 3 });
  const deferred = w.host.addThread(w.pr, { author: MONA, path: "src/pool.ts", line: 9 });
  const all = [named, nearby, farAway, untested, deferred];
  w.agents.script(
    fixed({
      dispositions: [
        ...withThreads(named.id, farAway.id),
        { finding: untested.id, kind: "fixed", sha: COMMIT },
        { finding: deferred.id, kind: "deferred", note: "Larger change.", tracking: "#12" },
      ],
      threadReplies: all.map((thread) => ({ threadId: thread.id, body: "Done.", resolves: true })),
    }),
  );
  await run(w);

  const after = new Map(w.host.peekThreads(w.pr).map((thread) => [thread.id, thread]));
  const reply = (id: string): string => after.get(id)?.replies[0]?.body ?? "";
  assert.equal(after.get(named.id)?.resolved, true);
  assert.equal(after.get(farAway.id)?.resolved, true, "position plays no part");
  assert.equal(after.get(nearby.id)?.resolved, false, "F1's fix does not count for it");
  assert.equal(after.get(untested.id)?.resolved, false, "it names no test");
  assert.equal(after.get(deferred.id)?.resolved, false, "a deferral closes nothing");

  // The first line is what the merge gate reads.
  assert.match(
    reply(named.id),
    new RegExp(`^Fixed in ${COMMIT}\\. Test: test/widget\\.test\\.ts\\n`, "u"),
  );
  assert.match(reply(deferred.id), /^Deferred to #12\.\n/u);
  assert.match(reply(nearby.id), /^\*\*Hail:\*\* the fixer gave no disposition/u);
  assert.match(reply(untested.id), /^\*\*Hail:\*\* .*claimed fixed, unproven\./u);
  assert.match(
    reply(untested.id),
    /No test proves this fix.*trusted account.*replies here, and then/u,
  );
  const verified = w.effects.all().filter(({ kind }) => kind === "fix-verified");
  assert.deepEqual(
    verified.map(({ key }) => key).sort(),
    [farAway.id, named.id].map((id) => `${id}:${COMMIT}`).sort(),
    "the gate's record, one for each thread whose own claim was proven",
  );
  assert.equal(verified[0]?.detail?.["test"], "test/widget.test.ts");
  const settled = (id: string) => {
    const [reply] = w.host.peekThreads(w.pr).find((one) => one.id === id)?.replies ?? [];
    return w.effects.has(THREAD, "thread-settled", `${id}:${reply?.id ?? ""}`);
  };
  assert.equal(await settled(deferred.id), true, "the gate's record of a deferral");
  for (const { id } of [named, nearby, untested]) assert.equal(await settled(id), false);
});

test("a thread declined on a trusted instruction is answered in the canonical form and left open", async () => {
  const w = await ready();
  w.agent.instructions = { specLines: [SPEC] };
  const thread = w.host.addThread(w.pr, { author: MONA });
  const [f1] = withThreads();
  w.agents.script(
    fixed({
      dispositions: [
        f1,
        { finding: thread.id, kind: "declined", reason: "As told.", specRef: SPEC },
      ],
      threadReplies: [{ threadId: thread.id, body: "Kept.", resolves: true }],
    }),
  );
  await run(w);
  const [after] = w.host.peekThreads(w.pr);
  assert.equal(after?.resolved, false, "whoever wrote it decides");
  assert.match(after?.replies[0]?.body ?? "", /^Declined\. Spec: .*keep the loop bound/u);
  const answers = () => w.host.peekThreads(w.pr)[0]?.replies ?? [];
  const recorded = (id = "") => w.effects.has(THREAD, "thread-settled", `${thread.id}:${id}`);
  assert.equal(await recorded(answers()[0]?.id), true, "the gate's record, for this very reply");

  // Somebody comments: the next round answers it anew, also at this head.
  const head = w.head();
  const comment = { id: "c1", author: MONA, body: "Are you sure?", published: true, edited: false };
  w.host.changeThread(w.pr, thread.id, { resolved: false, replies: [...answers(), comment] });
  await w.effects.record(THREAD, "thread-reopen", `${thread.id}:c1`, {});
  await recordVerdict(w);
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  const declined = (finding: string) => ({
    ...{ finding, kind: "declined", reason: "As told.", specRef: SPEC },
  });
  w.agents.script(
    fixed({
      dispositions: [declined("F1"), declined(thread.id)],
      threadReplies: [{ threadId: thread.id, body: "Yes.", resolves: true }],
    }),
  );
  await run(w);
  assert.equal(w.head(), head);
  assert.match(JSON.stringify(w.agents.calls.at(-1)?.request), /Are you sure\?/u);
  assert.deepEqual(
    answers().map(({ author }) => author?.login),
    [BOT.login, MONA.login, BOT.login],
  );
  assert.equal(await recorded(answers()[2]?.id), true);
  assert.equal(w.host.peekThreads(w.pr)[0]?.resolved, false);
});

test("a reply in a thread cannot ask a reviewer or an agent for work, whatever the fixer writes", async () => {
  const w = await ready();
  const thread = w.host.addThread(w.pr, { author: MONA });
  const body = "/review-helper review\n@review-helper implement this";
  w.agents.script(
    fixed({
      dispositions: withThreads(thread.id),
      threadReplies: [{ threadId: thread.id, body, resolves: true }],
    }),
  );
  await run(w);
  const text = w.host.peekThreads(w.pr)[0]?.replies[0]?.body ?? "";
  assert.ok(text.includes("review-helper"));
  assert.doesNotMatch(text, /@review-helper|^\/review-helper/mu);
});

test("a reply whose outcome is unknown is found again by its marker, not by its exact text", async () => {
  const w = await ready();
  const newHead = "1".repeat(40);
  const thread = w.host.addThread(w.pr, { author: MONA, path: "src/widget.ts", line: 2 });
  // An earlier attempt reached the forge, which stored the text its own way; the ledger never saw it confirmed.
  const marker = formatMarker("hail", "fix-reply", { head: newHead, thread: thread.id });
  await w.host.threads.reply(w.pr, thread.id, `Stored its own way.\n\n${marker}`);
  w.effects.seed(THREAD, "thread-reply", `${newHead}:${thread.id}`, "attempted", newHead);
  w.agents.script(
    fixed({
      dispositions: withThreads(thread.id),
      threadReplies: [{ threadId: thread.id, body: "Renamed.", resolves: true }],
    }),
  );
  await run(w);

  const [after] = w.host.peekThreads(w.pr);
  assert.equal(after?.replies.length, 1, "the reply is not posted a second time");
  assert.equal(after?.resolved, true, "and it counts as published");
});

test("a reply whose outcome is unknown is not repeated while the threads cannot be read", async () => {
  const w = await ready();
  const newHead = "1".repeat(40);
  const thread = w.host.addThread(w.pr, { author: MONA, path: "src/widget.ts", line: 2 });
  const marker = formatMarker("hail", "fix-reply", { head: newHead, thread: thread.id });
  await w.host.threads.reply(w.pr, thread.id, `Renamed.\n\n${marker}`);
  w.effects.seed(THREAD, "thread-reply", `${newHead}:${thread.id}`, "attempted", newHead);
  // The read right after the look into the ledger is the one that settles it.
  const reserve = w.effects.reserve.bind(w.effects);
  w.effects.reserve = (...args) => {
    if (args[1] === "thread-reply") w.host.fail("threads.list", "transient", { times: 1 });
    return reserve(...args);
  };
  w.agents.script(
    fixed({
      dispositions: withThreads(thread.id),
      threadReplies: [{ threadId: thread.id, body: "Renamed.", resolves: true }],
    }),
  );
  await assert.rejects(run(w), (error) => isHostError(error, "transient"));
  assert.equal(w.host.peekThreads(w.pr)[0]?.replies.length, 1);
});

test("a reply names its head: in a hidden marker, and in a line where the forge keeps no markers", () => {
  const judged: JudgedClaim = {
    finding: "thread-1",
    claimed: "fixed",
    judgement: "refuted",
    reason: "test-failed",
  };
  const settings = { markerNamespace: "hail", commandTags: ["bot:fix"] };
  const reply = { threadId: "thread-1", body: "Renamed. bot:fix" };
  const body = renderThreadReply(reply, judged, "a".repeat(40), settings);
  assert.ok(body.startsWith("**Hail:** thread-1: claimed fixed, refuted (test-failed)."));
  assert.doesNotMatch(body, /No test proves this fix/u);
  assert.ok(
    body.includes(formatMarker("hail", "fix-reply", { head: "a".repeat(40), thread: "thread-1" })),
  );
  const bare = { ...settings, markerNamespace: null };
  const first = renderThreadReply(reply, judged, "a".repeat(40), bare);
  assert.doesNotMatch(first, /<!--/u);
  assert.match(first, /Checked by Hail at `a{12}`\./u);
});

test("without markers, an earlier round's reply is not taken for this round's", async () => {
  const w = await ready({ markerNamespace: null });
  const newHead = "1".repeat(40);
  const thread = w.host.addThread(w.pr, { author: MONA });
  const claim: JudgedClaim = {
    finding: thread.id,
    claimed: "fixed",
    judgement: "verified",
    answer: `Fixed in ${COMMIT}. Test: test/widget.test.ts`,
  };
  const reply = { threadId: thread.id, body: "Done." };
  const old = renderThreadReply(reply, claim, "9".repeat(40), {
    markerNamespace: null,
    commandTags: [],
  });
  await w.host.threads.reply(w.pr, thread.id, old);
  w.effects.seed(THREAD, "thread-reply", `${newHead}:${thread.id}`, "attempted", newHead);
  w.agents.script(
    fixed({
      dispositions: withThreads(thread.id),
      threadReplies: [{ ...reply, resolves: true }],
    }),
  );
  await assert.rejects(run(w), { name: "PostUnsettledError" });
  w.clock.advance(30_000);
  await run(w);
  assert.equal(w.host.peekThreads(w.pr)[0]?.replies.length, 2, "this round's reply was missing");
});

test("every run with a final answer is one round, whatever became of the answer", async (t) => {
  const refusedPush: FixPushOutcome = {
    kind: "refused",
    violations: [{ rule: "protected-path", action: "needs-human" }],
  };
  const cases: readonly {
    readonly name: string;
    readonly steps: readonly ScriptedStep[];
    readonly push?: FixPushOutcome;
    readonly rounds: number;
    readonly brake: number;
  }[] = [
    { name: "pushed", steps: [fixed()], rounds: 1, brake: 0 },
    { name: "push refused", steps: [fixed()], push: refusedPush, rounds: 1, brake: 0 },
    {
      name: "no change",
      steps: [fixed()],
      push: { kind: "nothing-to-push", head: COMMIT },
      rounds: 1,
      brake: 0,
    },
    { name: "wrong start", steps: [fixed({ startHead: COMMIT })], rounds: 1, brake: 1 },
    { name: "malformed, repair turn included", steps: [noBlock, noBlock], rounds: 1, brake: 1 },
    { name: "crashed", steps: [fails("failed")], rounds: 0, brake: 1 },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const w = await ready();
      const headSha = w.head();
      await w.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
      if (item.push !== undefined) w.fixCheckouts.pushOutcome = item.push;
      w.agents.script(...item.steps);
      await run(w);
      const spent = (step: string) => w.steps.read({ threadKey: THREAD, headSha, step });
      assert.deepEqual([await spent("fix-run"), await spent("fix")], [item.rounds, item.brake]);
      // One counter: the step ledger the governor reads. The thread's own is not touched.
      assert.equal((await w.harness.threads.get(THREAD))?.cycle, 0);
    });
  }
});

test("a crash right after the push arrived leaves the round counted, once", async () => {
  const w = await ready();
  const headSha = w.head();
  w.fixCheckouts.onPushed = (head) => {
    w.host.pushHead(w.pr, head);
    throw new Error("the worker was killed");
  };
  w.agents.script(fixed());
  await assert.rejects(run(w), /killed/u);
  const spent = () => w.steps.read({ threadKey: THREAD, headSha, step: "fix-run" });
  assert.equal(await spent(), 1);

  // The job comes back, finds the pushed head and has nothing to repeat.
  assert.equal((await run(w)).reason, "no-verdict-at-head");
  assert.equal(await spent(), 1);
  assert.equal(w.agents.calls.length, 1);
});

const decline = (specRef: string): unknown => ({
  finding: "F1",
  kind: "declined",
  reason: "As told.",
  specRef,
});

/** A run that pushes nothing and answers F1 with one disposition. */
async function answering(
  disposition: unknown,
  findings: readonly Finding[] = [F1],
): Promise<World> {
  const w = await ready({ findings });
  w.agent.instructions = { specLines: [SPEC] };
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: w.head() };
  await w.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
  w.agents.script(fixed({ dispositions: [disposition] }));
  return w;
}

test("a fix says in the log that `Spec:` lines were not used", async () => {
  const w = await answering(decline(SPEC));
  w.agent.instructions = {
    specLines: [],
    ignoredSpecLines: { count: 1, reason: "last-editor-not-trusted" },
  };
  await run(w);
  assert.ok(w.log.names().includes("instructions.ignored"));
});

test("the fixer cannot answer for the review: a declined finding stays open and a person is told once", async () => {
  // The line it cites is in force. Whether it has anything to do with the finding, nobody has judged.
  const w = await answering(decline(SPEC));
  const head = w.head();
  const outcome = await run(w);

  assert.equal(outcome.reason, "findings-open");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"], "no next stage and no merge");
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /1 blocking finding\(s\) were declined/u);
  assert.match(told, /`Spec:` line in the description and comment `bot:review`/u, "the way out");
  const rows = await w.verdicts.atHead(THREAD, head);
  assert.deepEqual(
    rows.map(({ source, verdict }) => [source, verdict]),
    [["internal", "changes"]],
  );
  assert.equal(await w.steps.read({ threadKey: THREAD, headSha: head, step: "fix-run" }), 1);
  assert.match(w.posted()[0] ?? "", /nothing to push/u);

  const again = await run(w);
  assert.equal(again.reason, "findings-open");
  assert.equal(w.agents.calls.length, 1, "no model is asked the same again");
  assert.equal(
    again.followUps?.[0]?.dedupeKey,
    outcome.followUps?.[0]?.dedupeKey,
    "and nobody is told twice",
  );
});

test("findings a round left open are worked on again when a person asks, and new ones at once", async () => {
  const left = async (): Promise<World> => {
    const w = await answering(decline(SPEC));
    await run(w);
    w.agents.script(fixed({ dispositions: [decline(SPEC)] }));
    return w;
  };
  const retried = await left();
  await voidStops(retried.harness.deps, THREAD, retried.head(), false);
  await run(retried);
  assert.equal(retried.agents.calls.length, 2, "a retry voids it");

  const asked = await left();
  await run(asked, { askedIn: "comment-9" });
  assert.equal(asked.agents.calls.length, 2, "the fix command");

  // Another review of the same commit numbers its findings from F1 again.
  const other = await left();
  await recordVerdict(other, "changes", [{ ...F1, title: "Another defect" }]);
  await run(other);
  assert.equal(other.agents.calls.length, 2, "the same id, another finding");
});

const unchanged = (finding: string, ground = "not-ours"): unknown => ({
  finding,
  kind: "no-change",
  ground,
  reason: "The upstream copy has to change.",
  source: "vendor/header.js",
});

test("a round that only leaves findings unchanged posts one notice and no summary", async () => {
  const w = await ready();
  const head = w.head();
  const thread = w.host.addThread(w.pr, { author: MONA, path: "src/widget.ts", line: 2 });
  await w.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(
    fixed({
      dispositions: [unchanged("F1"), unchanged(thread.id, "repo-rule")],
      threadReplies: [{ threadId: thread.id, body: "Leaving it.", resolves: true }],
    }),
  );
  const outcome = await run(w);

  assert.equal(outcome.reason, "fixer-no-change");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.deepEqual(w.posted(), [], "no nothing-to-push summary");
  assert.equal(notices(outcome).length, 1);
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /fixer-no-change/u);
  assert.match(told, /left unchanged/u);
  assert.match(told, /copy from outside this repository/u);
  assert.match(told, /vendor\/header\.js/u);
  assert.match(told, /The upstream copy has to change/u);
  assert.match(told, /repository's written rules forbid/u);
  assert.match(told, /Make the change where it belongs/u);
  assert.match(told, /`Spec:` line in the description and comment `bot:review`/u);
  assert.doesNotMatch(told, /nothing to push/u);
  const [after] = w.host.peekThreads(w.pr);
  assert.equal(after?.resolved, false);
  assert.match(after?.replies[0]?.body ?? "", /left unchanged/u);
  assert.doesNotMatch(after?.replies[0]?.body ?? "", /^(?:Fixed in|Declined\.|Deferred to)/u);
  assert.equal(
    await w.effects.has(THREAD, "thread-settled", `${thread.id}:${after?.replies[0]?.id ?? ""}`),
    false,
  );
  const rows = await w.verdicts.atHead(THREAD, head);
  assert.deepEqual(
    rows.map(({ source, verdict }) => [source, verdict]),
    [["internal", "changes"]],
  );

  const again = await run(w);
  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 1, "no model is asked the same again");
  assert.deepEqual(followUpKinds(again), ["run.notice"]);
  assert.equal(again.followUps?.[0]?.dedupeKey, outcome.followUps?.[0]?.dedupeKey);
  const repeated = JSON.stringify(notices(again)[0]);
  assert.match(repeated, /F1 was left unchanged/u);
  assert.match(repeated, /vendor\/header\.js/u);
  // The thread is not a blocking finding, so its no-change is not repeated.
  assert.doesNotMatch(repeated, /written rules forbid/u);
  assert.equal(notices(again)[0]?.["what"], notices(outcome)[0]?.["what"]);
});

test("a pushed round names an accepted no-change on the finding's line", async () => {
  const f2: Finding = { ...F1, id: "F2", title: "Copied header", file: "vendor/header.js" };
  const w = await ready({ findings: [F1, f2] });
  w.agents.script(
    fixed({
      dispositions: [
        {
          finding: "F1",
          kind: "fixed",
          sha: COMMIT,
          test: "test/widget.test.ts",
          testName: "counts",
        },
        unchanged("F2", "needs-person"),
      ],
    }),
  );
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(followUpKinds(outcome), ["run.internal-review"]);
  assert.ok(w.fixCheckouts.calls.includes("sourceFile"));
  const [summary] = w.posted();
  assert.match(summary ?? "", /What the host found:/u);
  assert.match(summary ?? "", /F1: claimed fixed, verified/u);
  assert.match(
    summary ?? "",
    /F2 was left unchanged \(it needs something only a person can supply or approve\)\. Source: `vendor\/header\.js`\. The upstream copy has to change\./u,
  );
});

test("an advisory finding left unchanged does not stop the pull request", async () => {
  const w = await ready({
    stages: { internal: "advisory", external: "off" },
    advisoryFindings: "fix",
  });
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(fixed({ dispositions: [unchanged("F1")] }));
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-answered");
  assert.deepEqual(followUpKinds(outcome), ["run.merge"]);
  assert.equal(notices(outcome).length, 0);
  assert.match(w.posted()[0] ?? "", /F1 was left unchanged/u);
});

test("a commit is kept and not pushed when no answer claims it fixed", async () => {
  // Rounds that script nothing-to-push have no commit: the head stays. None of them expects a push.
  const answers: readonly { readonly disposition: unknown; readonly reason: string }[] = [
    { disposition: unchanged("F1"), reason: "fixer-no-change" },
    { disposition: decline(SPEC), reason: "findings-open" },
    {
      disposition: {
        finding: "F1",
        kind: "deferred",
        note: "Needs a design.",
        tracking: "follow-up",
      },
      reason: "findings-open",
    },
  ];
  for (const { disposition, reason } of answers) {
    const w = await ready();
    w.agent.instructions = { specLines: [SPEC] };
    w.fixCheckouts.checkRuns = [{ kind: "passed" }];
    w.agents.script(fixed({ dispositions: [disposition] }));
    const outcome = await run(w);
    assert.equal(outcome.reason, reason);
    assert.equal(
      w.fixCheckouts.calls.some((call) => call.startsWith("push:")),
      false,
    );
    assert.equal(w.fixCheckouts.calls.includes("runChecks"), false);
    assert.equal(w.fixCheckouts.calls.includes("observeClaim"), false);
    assert.equal(w.fixCheckouts.calls.includes("preserve"), true);
  }
});

test("an unfinished round that made a commit says the commit was kept and not pushed", async () => {
  const f2: Finding = { ...F1, id: "F2", title: "Names", file: "src/names.ts", line: 4 };
  const w = await ready({ findings: [F1, f2] });
  w.agents.script(
    fixed({
      dispositions: [{ finding: "F1", kind: "deferred", note: "Later.", tracking: "follow-up" }],
    }),
  );
  const outcome = await run(w);
  assert.equal(outcome.reason, "no-change");
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /made a commit and it was not pushed/u);
  assert.match(told, /kept and not pushed/u);
  assert.match(told, /did not answer every finding/u);
  assert.doesNotMatch(told, /ended without a commit/u);
  assert.doesNotMatch(told, /changed nothing/u);
  assert.equal(w.fixCheckouts.calls.includes("preserve"), true);
  assert.equal(
    w.fixCheckouts.calls.some((call) => call.startsWith("push:")),
    false,
  );
});

test("a no-change source is posted as code and cannot mention an account", async () => {
  const source = "types/@name/index.d.ts";
  const f2: Finding = { ...F1, id: "F2", title: "Types", file: source };
  const w = await ready({ findings: [F1, f2] });
  const thread = w.host.addThread(w.pr, { author: MONA, path: source, line: 1 });
  await w.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
  w.agents.script(
    fixed({
      dispositions: [
        {
          finding: "F1",
          kind: "fixed",
          sha: COMMIT,
          test: "test/widget.test.ts",
          testName: "counts",
        },
        { finding: "F2", kind: "no-change", ground: "not-ours", reason: "Upstream.", source },
        {
          finding: thread.id,
          kind: "no-change",
          ground: "repo-rule",
          reason: "The rules.",
          source,
        },
      ],
      threadReplies: [{ threadId: thread.id, body: "Leaving the types.", resolves: false }],
    }),
  );
  await run(w);
  const marked = /`types\/@\u200bname\/index\.d\.ts`/u;
  assert.match(w.posted()[0] ?? "", marked);
  assert.match(w.host.peekThreads(w.pr)[0]?.replies[0]?.body ?? "", marked);
});

test("a no-change whose source is not a file is not told as a rejected decline", async () => {
  const w = await answering(unchanged("F1"));
  w.fixCheckouts.sourceMode = null;
  const outcome = await run(w);
  assert.equal(outcome.reason, "source-not-file");
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /not a file of this commit/u);
  assert.doesNotMatch(told, /maintainer instruction/u);
});

test("a mixed no-change round still names the answers whose files were found", async () => {
  const f2: Finding = { ...F1, id: "F2", title: "Missing", file: "missing.txt" };
  const w = await ready({ findings: [F1, f2] });
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.fixCheckouts.sourceModes = { "missing.txt": null };
  w.agents.script(
    fixed({
      dispositions: [
        unchanged("F1"),
        {
          finding: "F2",
          kind: "no-change",
          ground: "needs-person",
          reason: "Somebody has to name the file.",
          source: "missing.txt",
        },
      ],
    }),
  );
  const outcome = await run(w);
  assert.equal(outcome.reason, "source-not-file");
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /not a file of this commit/u);
  assert.match(told, /vendor\/header\.js/u);
  assert.match(told, /copy from outside this repository/u);
  assert.doesNotMatch(told, /maintainer instruction/u);
});

test("a no-change whose file cannot be read is not a finished round", async () => {
  const w = await answering(unchanged("F1"));
  w.agents.script(fixed({ dispositions: [unchanged("F1")] }));
  w.fixCheckouts.sourceFault = new Error("git failed");
  await assert.rejects(() => run(w), TransientError);
  await assert.rejects(() => run(w), TransientError);
  assert.equal(w.agents.calls.length, 2, "the finding was not left open");
});

test("an abort while reading a no-change source is not turned into a retry", async () => {
  const w = await answering(unchanged("F1"));
  const abort = new Error("stopped");
  abort.name = "AbortError";
  w.fixCheckouts.sourceFault = abort;
  await assert.rejects(
    () => run(w),
    (error: unknown) => error === abort,
  );
});

test("an abort while judging an unpushed commit keeps the work", async () => {
  const w = await ready();
  const abort = new Error("stopped");
  abort.name = "AbortError";
  w.fixCheckouts.sourceFault = abort;
  w.agents.script(fixed({ dispositions: [unchanged("F1")] }));
  await assert.rejects(
    () => run(w),
    (error: unknown) => error === abort,
  );
  assert.equal(w.fixCheckouts.calls.includes("preserve"), true);
  assert.equal(
    w.fixCheckouts.calls.some((call) => call.startsWith("push:")),
    false,
  );
});

test("a broken git directory while judging an unpushed commit is not preserved", async () => {
  const w = await ready();
  w.fixCheckouts.sourceFault = new WorkspaceTamperedError();
  w.agents.script(fixed({ dispositions: [unchanged("F1")] }));
  await assert.rejects(
    () => run(w),
    (error: unknown) => error instanceof WorkspaceTamperedError,
  );
  assert.equal(w.fixCheckouts.calls.includes("preserve"), false);
});

test("several no-change answers share one notice without losing a finding", async () => {
  const grounds = ["not-ours", "needs-person", "repo-rule", "not-a-problem"] as const;
  const files = ["vendor/a.js", "vendor/b.js", "vendor/c.js", "vendor/d.js"];
  const phrases = [
    "copy from outside this repository",
    "only a person can supply",
    "written rules forbid",
    "the finding is wrong",
  ];
  const findings = files.map((file, index) => ({
    ...F1,
    id: `F${String(index + 1)}`,
    title: `Finding ${String(index + 1)}`,
    file,
  }));
  const w = await ready({ findings });
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(
    fixed({
      dispositions: findings.map((finding, index) => ({
        finding: finding.id,
        kind: "no-change",
        ground: grounds[index],
        reason: `Because ${"x".repeat(450)}`,
        source: files[index],
      })),
    }),
  );
  const outcome = await run(w);
  assert.equal(outcome.reason, "fixer-no-change");
  const payload = notices(outcome)[0];
  assert.ok(payload);
  const detail = payload["detail"];
  const what = payload["what"];
  assert.equal(typeof detail, "string");
  assert.equal(typeof what, "string");
  if (typeof detail !== "string" || typeof what !== "string") return;
  assert.ok(detail.length <= 1_000);
  const actions = payload["actions"];
  assert.ok(Array.isArray(actions));
  const rendered = renderNotice(
    {
      kind: "gate-blocked",
      threadKey: THREAD,
      head,
      reason: "fixer-no-change",
      what,
      why: detail,
      actions: actions.filter((item): item is string => typeof item === "string"),
    },
    { commandTags: Object.values(DEFAULT_COMMAND_TAG_SET), markerNamespace: null },
  );
  const why = rendered.split("\n").find((line) => line.startsWith("- Why:")) ?? "";
  assert.equal(why.includes("[truncated:"), false);
  findings.forEach((finding, index) => {
    assert.match(why, new RegExp(finding.id, "u"));
    assert.match(why, new RegExp(phrases[index] ?? "", "u"));
    assert.match(why, new RegExp(files[index] ?? "", "u"));
  });
  const again = await run(w);
  assert.equal(again.reason, "fixer-no-change");
  assert.equal(notices(again)[0]?.["detail"], detail);
  assert.equal(w.agents.calls.length, 1);
});

test("a decision notice gives up the reason first and keeps that the file was added", () => {
  const reason = "y".repeat(400);
  const lines = "Keep this header exactly as the upstream copy has it. Leave the rest of the line.";
  const text = noChangeWhy(
    [
      {
        finding: "F1",
        ground: "not-ours",
        source: "vendor/header.js",
        reason,
        lines,
        quote: "QUOTE-ONLY-MARKER that is not the lines",
        byDecision: true,
        newHere: true,
        changedHere: true,
      },
    ],
    [],
    400,
  );
  assert.ok(text.length <= 400);
  assert.equal(text.includes(reason), false);
  assert.equal(text.includes("QUOTE-ONLY-MARKER"), false);
  assert.match(text, /Leave the rest of the line/u);
  assert.match(text, /Added by this pull request\./u);
  assert.match(text, /F1/u);
  assert.match(text, /vendor\/header\.js/u);
});

test("a no-change notice that cannot name every finding ends with how many remain", () => {
  const facts = [1, 2, 3, 4, 5, 6].map((n) => ({
    finding: `F${String(n)}`,
    ground: "repo-rule" as const,
    source: `vendor/file-${String(n)}.js`,
    reason: `Because ${"x".repeat(400)}`,
  }));
  const text = noChangeWhy(facts, [], 180);
  assert.ok(text.length <= 180);
  assert.match(text, /and \d+ more$/u);
  const named = [...text.matchAll(/\bF\d\b/gu)].map((match) => match[0]);
  assert.ok(named.length > 0 && named.length < facts.length);
  named.forEach((id, index) => {
    assert.equal(id, `F${String(index + 1)}`);
  });
});

test("a blocking no-change notice also names the other open blocking findings", async () => {
  const f2: Finding = { ...F1, id: "F2", title: "Bounds", file: "src/bounds.ts", line: 4 };
  const f3: Finding = { ...F1, id: "F3", title: "Names", file: "src/names.ts", line: 8 };
  const w = await ready({ findings: [F1, f2, f3] });
  const head = w.head();
  w.agent.instructions = { specLines: [SPEC] };
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  await w.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
  w.agents.script(
    fixed({
      dispositions: [
        unchanged("F1"),
        { finding: "F2", kind: "declined", reason: "As told.", specRef: SPEC },
        { finding: "F3", kind: "deferred", note: "Later.", tracking: "#12" },
      ],
    }),
  );
  const outcome = await run(w);
  assert.equal(outcome.reason, "fixer-no-change");
  assert.deepEqual(w.posted(), []);
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /F1 was left unchanged/u);
  assert.match(told, /F2: Declined\. Spec:/u);
  assert.match(told, /keep the loop bound as it is/u);
  assert.match(told, /F3: Deferred to #12\./u);

  const again = await run(w);
  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 1);
  assert.equal(notices(again)[0]?.["detail"], notices(outcome)[0]?.["detail"]);
});

test("a crash after the left-open row posts one notice and does not ask again", async () => {
  const f2: Finding = {
    ...F1,
    id: "F2",
    title: "Copied header",
    file: "vendor/header.js",
    line: 9,
  };
  const w = await ready({ findings: [F1, f2] });
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  await w.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
  w.agents.script(fixed({ dispositions: [unchanged("F1"), unchanged("F2")] }));
  const ledger = w.effects;
  const confirm = ledger.confirm.bind(ledger);
  let thrown = false;
  ledger.confirm = (threadKey, kind, key, detail) => {
    const done = confirm(threadKey, kind, key, detail);
    if (thrown || kind !== "fix-left-open") return done;
    thrown = true;
    return done.then(() => {
      throw new Error("killed after the left-open row");
    });
  };
  await assert.rejects(run(w), /killed after the left-open row/u);
  const rows = w.effects.all().filter((row) => row.kind === "fix-left-open");
  assert.equal(rows.length, 1);
  const listed = rows[0]?.detail?.["findings"];
  assert.ok(Array.isArray(listed) && listed.length === 2);

  const again = await run(w);
  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 1);
  const told = JSON.stringify(notices(again)[0]);
  assert.match(told, /F1 was left unchanged/u);
  assert.match(told, /F2 was left unchanged/u);
});

test("a later job does not repeat a no-change for a finding the review dropped", async () => {
  const w = await ready();
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(fixed({ dispositions: [unchanged("F1")] }));
  assert.equal((await run(w)).reason, "fixer-no-change");

  const f2: Finding = { ...F1, id: "F2", title: "Bounds", file: "src/bounds.ts", line: 4 };
  await recordVerdict(w, "changes", [f2]);
  w.agent.instructions = { specLines: [SPEC] };
  w.agents.script(
    fixed({
      dispositions: [{ finding: "F2", kind: "declined", reason: "As told.", specRef: SPEC }],
    }),
  );
  assert.equal((await run(w)).reason, "findings-open");

  const again = await run(w);
  assert.equal(again.reason, "findings-open");
  assert.equal(w.agents.calls.length, 2, "the open finding is not asked again");
  const told = JSON.stringify(notices(again)[0]);
  assert.match(told, /findings-open/u);
  assert.doesNotMatch(told, /left unchanged/u);
  assert.doesNotMatch(told, /upstream copy/u);
});

test("a reused finding id does not keep the previous no-change on the new finding", async () => {
  const w = await ready();
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(fixed({ dispositions: [unchanged("F1")] }));
  assert.equal((await run(w)).reason, "fixer-no-change");

  await recordVerdict(w, "changes", [
    { ...F1, title: "Another defect", file: "src/other.ts", line: 9 },
  ]);
  w.agent.instructions = { specLines: [SPEC] };
  w.agents.script(fixed({ dispositions: [decline(SPEC)] }));
  assert.equal((await run(w)).reason, "findings-open");
  const stored = (await w.effects.get(THREAD, "fix-left-open", head))?.detail?.["noChange"];
  assert.ok(Array.isArray(stored) && stored.length === 1);
  assert.equal((stored[0] as { finding?: string }).finding, "F1");
  assert.equal(typeof (stored[0] as { key?: string }).key, "string");

  const again = await run(w);
  assert.equal(again.reason, "findings-open");
  assert.equal(w.agents.calls.length, 2);
  const told = JSON.stringify(notices(again)[0]);
  assert.match(told, /findings-open/u);
  assert.doesNotMatch(told, /left unchanged/u);
  assert.doesNotMatch(told, /upstream copy/u);
});

test("an older per-finding row without facts still counts as left open", async () => {
  const w = await ready();
  const head = w.head();
  const { title, file, line } = F1;
  const print = fingerprintFinding(
    { title, ...(file === undefined ? {} : { file }), ...(line === undefined ? {} : { line }) },
    "internal",
  );
  const key = `${head}:${F1.id}:${diffHash(JSON.stringify([print.path, print.line, print.titleHash]))}`;
  await w.effects.confirm(THREAD, "fix-left-open", key, {});
  const outcome = await run(w);
  assert.equal(outcome.reason, "findings-open");
  assert.equal(w.agents.calls.length, 0);
});

test("a rejected decline is not an answer: one notice, no pass", async () => {
  const w = await answering(decline("S-00000000"));
  const outcome = await run(w);
  assert.equal(outcome.reason, "decline-rejected");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  const rows = await w.verdicts.atHead(THREAD, w.head());
  assert.deepEqual(
    rows.map((row) => row.source),
    ["internal"],
  );
  assert.equal(await w.steps.read({ threadKey: THREAD, headSha: w.head(), step: "fix-run" }), 1);
});

test("a finding that stays open gives no pass: a person is told once", async (t) => {
  await t.test("a deferred finding", async () => {
    const w = await answering({
      finding: "F1",
      kind: "deferred",
      note: "Needs a design.",
      tracking: "follow-up",
    });
    const outcome = await run(w);
    assert.equal(outcome.kind, "done");
    assert.equal(outcome.reason, "findings-open");
    assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
    assert.equal((await w.verdicts.atHead(THREAD, w.head())).length, 1);
    assert.match(w.posted()[0] ?? "", /F1: claimed deferred, deferred/u);
  });

  await t.test("a size finding beside a declined one", async () => {
    const size: Finding = { ...F1, id: "S1", title: "Too large", category: "size" };
    const w = await answering(decline(SPEC), [F1, size]);
    const outcome = await run(w);
    assert.equal(outcome.reason, "findings-open");
    assert.equal((await w.verdicts.atHead(THREAD, w.head())).length, 1);
  });
});

test("shadow mode: every step runs as a recorded, held-back effect and the round ends terminally", async () => {
  const w = await ready();
  const thread = w.host.addThread(w.pr, { author: MONA, path: "src/widget.ts", line: 2 });
  await w.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
  const before = w.head();
  w.harness.mode = "shadow";
  const step = fixed({
    dispositions: withThreads(thread.id),
    threadReplies: [{ threadId: thread.id, body: "Renamed.", resolves: true }],
  });
  w.agents.script(step);
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-shadowed");
  assert.deepEqual(
    w.fixCheckouts.calls,
    [
      ...["commitLeftovers", "pendingDiff", "push:dry-run", "keepCommit"],
      ...["observeClaim", "observeClaim"],
    ],
    "the commit is kept, and the claim checks run against the local head",
  );
  assert.equal(w.head(), before);
  assert.deepEqual(w.posted(), []);
  const [after] = w.host.peekThreads(w.pr);
  assert.equal(after?.replies.length, 0);
  assert.equal(after?.resolved, false);
  assert.deepEqual(
    outcome.followUps,
    [unpushedReviewJob(THREAD, before, "f".repeat(40))],
    "the stored commit is reviewed next; nothing else is queued",
  );
  assert.deepEqual(
    w.log.events
      .filter((event) => event.name === "effect.would")
      .map((event) => event.fields["op"]),
    ["git.push", "threads.reply", "threads.setResolved", "comments.post"],
  );
  const rows = w.effects.all();
  assert.deepEqual(rows.map((row) => row.kind).sort(), [
    "fix-author",
    "fix-claims",
    "fix-post",
    "fix-push",
    "fix-shadowed",
    "fix-size",
    "fix-verified",
    "notice.terminal",
    "thread-reply",
    "thread-resolve",
    "thread-would-resolve",
  ]);
  assert.ok(
    rows.every((row) => row.detail?.["shadow"] === true),
    "every row is flagged",
  );
  assert.deepEqual(
    rows
      .filter((row) => typeof row.detail?.["text"] === "string")
      .map((row) => row.kind)
      .sort(),
    ["fix-post", "thread-reply"],
    "what would have been posted is kept whole",
  );
  assert.equal(await w.steps.read({ threadKey: THREAD, headSha: before, step: "fix-run" }), 1);
  assert.equal(w.fixCheckouts.released, 1);

  // The router reads this record as a terminal notice, so the thread is carried and nothing is planned.
  const terminal = { threadKey: THREAD, kind: "notice.terminal", key: before };
  assert.equal(
    await isDone(w.deps, { host: w.deps.forges.get(w.host.forgeId), repo: w.pr.repo }, terminal),
    true,
  );
  assert.equal((await run(w)).reason, "already-shadowed");
  assert.equal(w.agents.calls.length, 1, "a duplicate job runs no model");

  // Live again: the flagged rows stand for nothing and the fix is pushed for real.
  w.harness.mode = "live";
  w.agents.script(step);
  assert.equal((await run(w)).reason, "fix-pushed");
  assert.equal(w.host.peekThreads(w.pr)[0]?.resolved, true);
  assert.equal(w.posted().length, 1);
});

test("shadow mode still refuses what the push checks refuse", async () => {
  const w = await ready();
  w.harness.mode = "shadow";
  w.fixCheckouts.pushOutcome = {
    kind: "refused",
    violations: [{ rule: "protected-path", action: "needs-human" }],
  };
  w.agents.script(fixed());
  const outcome = await run(w);
  assert.equal(outcome.reason, "push-refused");
  assert.deepEqual(
    w.fixCheckouts.calls.filter((call) => call.startsWith("push")),
    ["push:dry-run"],
  );
  assert.ok(!w.fixCheckouts.calls.includes("keepCommit"), "a refused commit is not stored");
});

test("shadow mode: a commit too large to store ends in one notice, and the round does not run again", async () => {
  const w = await ready();
  w.harness.mode = "shadow";
  w.fixCheckouts.keepOutcome = "too-large";
  w.agents.script(fixed());
  const outcome = await run(w);
  assert.equal(outcome.reason, "shadow-commit-too-large");
  assert.deepEqual(
    outcome.followUps?.map((job) => job.kind),
    ["run.notice"],
  );
  // A repeated job says it again: the first notice may have been lost. The notice handler posts one per head.
  const repeated = await run(w);
  assert.equal(repeated.reason, "shadow-commit-too-large");
  assert.deepEqual(notices(repeated), notices(outcome));
  assert.equal(w.agents.calls.length, 1);
});

test("a commit with a secret in it is never stored in shadow mode, and a live fix stores none", async () => {
  const w = await ready();
  w.agents.script(fixed());
  assert.equal((await run(w)).reason, "fix-pushed");
  assert.ok(!w.fixCheckouts.calls.includes("keepCommit"));

  const s = await ready();
  s.harness.mode = "shadow";
  s.fixCheckouts.diff =
    "diff --git a/.env b/.env\nnew file mode 100644\n--- /dev/null\n+++ b/.env\n@@ -0,0 +1 @@\n+WIDGET_MODE=fast\n";
  s.agents.script(fixed());
  assert.equal((await run(s)).reason, "secrets-in-commit");
  assert.ok(!s.fixCheckouts.calls.includes("keepCommit"));
});

test("writes off: the fixer is not run", async () => {
  const w = await ready();
  w.harness.mode = "off";
  const outcome = await run(w);
  assert.equal(outcome.reason, "writes-off");
  assert.equal(w.agents.calls.length, 0);
});

test("a repository taken over by another instance during the run is not pushed to", async () => {
  const w = await ready();
  w.agents.script((runner, request) => {
    w.harness.epoch += 1;
    return fixed()(runner, request);
  });
  await assert.rejects(run(w), RunnersPausedError, "queued again, never dropped as ignored");
  assert.ok(!w.fixCheckouts.calls.some((call) => call.startsWith("push")));
  assert.deepEqual(w.posted(), []);
  assert.ok(w.fixCheckouts.calls.includes("preserve"));
});

test("a repository taken over after the push pauses the job before the next write", async () => {
  const w = await ready();
  w.fixCheckouts.onPushed = (head) => {
    w.host.pushHead(w.pr, head);
    w.harness.epoch += 1;
  };
  w.agents.script(fixed());
  await assert.rejects(run(w), RunnersPausedError);
  assert.deepEqual(w.posted(), []);
});

test("a queued pull request leaves the merge queue before a fixer starts, or nothing is run", async (t) => {
  const queued = async (): Promise<World> => {
    const w = await ready();
    w.host.enableMergeQueue(w.pr.repo, w.pull().baseBranch);
    w.host.setQueueState(w.pr, "queued");
    w.agents.script(fixed());
    return w;
  };
  const pushed = (w: World): boolean =>
    w.fixCheckouts.calls.some((call) => call.startsWith("push"));

  await t.test("dequeued first, then run and pushed", async () => {
    const w = await ready();
    w.host.enableMergeQueue(w.pr.repo, w.pull().baseBranch);
    w.host.setQueueState(w.pr, "queued");
    let outAtStart = -1;
    w.agents.script((...asked) => {
      outAtStart = w.host.callsTo("mergeQueue.dequeue").length;
      // Somebody queues it again while the agent works: it is taken out once more before the push.
      w.host.setQueueState(w.pr, "queued");
      w.host.editQueueEntry(w.pr, { enqueuedAt: "2026-01-01T01:00:00.000Z" });
      return fixed()(...asked);
    });
    let inQueue: unknown = "not pushed";
    const onPushed = w.fixCheckouts.onPushed;
    w.fixCheckouts.onPushed = (head) => {
      inQueue = w.host.callsTo("mergeQueue.dequeue").length;
      onPushed(head);
    };
    assert.equal((await run(w)).reason, "fix-pushed");
    assert.equal(outAtStart, 1);
    assert.equal(inQueue, 2);
  });
  await t.test("the check for another merger goes back before that", async () => {
    const cleared = async (): Promise<World> => {
      const w = await queued();
      assert.ok(w.harness.settings !== null);
      w.harness.settings = { ...w.harness.settings, clearCheck: "hail/clear" };
      const said = { name: "hail/clear", sha: w.head(), summary: "clear: ok" };
      await w.host.checks.publishOwn?.(w.pr.repo, { ...said, state: "success" });
      return w;
    };
    const w = await cleared();
    assert.equal((await run(w)).reason, "fix-pushed");
    const order = w.host
      .writes()
      .filter(({ op }) => op === "checks.publishOwn" || op === "mergeQueue.dequeue")
      .map(({ op, args }) => (op === "mergeQueue.dequeue" ? "out" : (args[1] as OwnCheck).state));
    assert.deepEqual(order.slice(0, 3), ["success", "pending", "out"]);

    const stuck = await cleared();
    stuck.host.fail("checks.publishOwn", "transient", { times: 1 });
    await assert.rejects(run(stuck), HostError);
    assert.deepEqual([stuck.agents.calls.length, pushed(stuck)], [0, false]);
    assert.equal(stuck.host.callsTo("mergeQueue.dequeue").length, 0, "it stays in the queue");
  });
  for (const op of ["mergeQueue.dequeue", "mergeQueue.entry"] as const) {
    await t.test(`${op} fails`, async () => {
      const w = await queued();
      w.host.fail(op, "transient", { times: 1 });
      await assert.rejects(run(w), HostError);
      assert.equal(w.agents.calls.length, 0);
      assert.equal(pushed(w), false);
      assert.deepEqual(w.runs.started, [], "no run to give back");
      assert.deepEqual(w.budget.reserved, [], "and no budget");
    });
  }
  await t.test("people are told in the summary, once, and not about Hail's own entry", async () => {
    const said = /took this pull request out of the merge queue to work on it\./u;
    const theirs = await queued();
    assert.equal((await run(theirs)).reason, "fix-pushed");
    assert.equal(theirs.posted().filter((body) => said.test(body)).length, 1);
    assert.equal(theirs.posted().length, 1, "no comment of its own");

    const own = await queued();
    const [id = ""] = own.deps.self(own.pr.repo.forgeId).accountIds;
    own.host.editQueueEntry(own.pr, { enqueuedBy: { id, login: "hail-bot", isBot: true } });
    assert.equal((await run(own)).reason, "fix-pushed");
    assert.ok(!own.posted().some((body) => said.test(body)));
  });
  await t.test("a stop says it in its notice, any other end in one short comment", async () => {
    const again =
      /out of the merge queue to work on it; nothing was pushed, so it can be queued again\./u;
    const stopped = await queued();
    stopped.fixCheckouts.pushOutcome = { kind: "refused", violations: [] };
    const [notice, ...more] = notices(await run(stopped));
    assert.match(JSON.stringify(notice?.["what"]), again);
    assert.deepEqual(more, []);
    assert.deepEqual(stopped.posted(), []);

    const moved = await queued();
    moved.fixCheckouts.pushOutcome = { kind: "head-moved", remoteHead: "d".repeat(40) };
    assert.equal((await run(moved)).reason, "head-moved");
    assert.equal(moved.posted().length, 1);
    assert.match(moved.posted()[0] ?? "", again);
  });
  await t.test("a job that failed after it left the queue: the next one says it", async () => {
    const w = await queued();
    w.fixCheckouts.pushOutcome = { kind: "unknown" };
    await assert.rejects(run(w), TransientError);
    assert.deepEqual(w.posted(), []);
    w.fixCheckouts.pushOutcome = { kind: "refused", violations: [] };
    w.agents.script(fixed());
    assert.match(JSON.stringify(notices(await run(w))[0]?.["what"]), /can be queued again/u);
  });
  await t.test("queued again before the push is refused: tried again, no notice", async () => {
    const w = await ready();
    w.host.enableMergeQueue(w.pr.repo, w.pull().baseBranch);
    w.agents.script(fixed());
    w.fixCheckouts.pushOutcome = () => {
      w.host.setQueueState(w.pr, "queued");
      return { kind: "remote-refused", because: "branch-rules" };
    };
    await assert.rejects(run(w), TransientError);
    assert.deepEqual(w.posted(), []);
  });
  await t.test("the repository changes hands after the dequeue: nothing is pushed", async () => {
    const w = await queued();
    const confirm = w.effects.confirm.bind(w.effects);
    w.effects.confirm = async (...row) => {
      await confirm(...row);
      // The last thing written before the push: the answer kept for the commit that is to leave.
      if (row[1] === "fix-answer") w.harness.epoch += 1;
    };
    await assert.rejects(run(w), RunnersPausedError, "queued again for whoever owns it now");
    assert.equal(w.host.callsTo("mergeQueue.dequeue").length, 1);
    assert.equal(pushed(w), false);
    assert.ok(w.fixCheckouts.calls.includes("preserve"));
    assert.deepEqual(w.posted(), []);
  });
  await t.test("still queued although a dequeue is on record", async () => {
    const w = await queued();
    w.effects.seed(THREAD, "fix-dequeue", `${w.head()}:`, "confirmed", w.head());
    await assert.rejects(run(w), /still in the merge queue/u);
    assert.equal(pushed(w), false);
  });
});

test("a mode that leaves live right before the push: no push is recorded and the job is retried", async () => {
  const w = await ready();
  w.fixCheckouts.pushOutcome = { kind: "would-push", head: COMMIT, files: 1 };
  w.agents.script(fixed());
  await assert.rejects(run(w), TransientError);
  // Only what belongs to the commit that was about to leave, and that it never left.
  assert.deepEqual(
    w.effects.all().map((row) => row.kind),
    ["fix-size", "fix-author", "fix-answer", "fix-push-outcome"],
  );
  const size = w.effects.all()[0]?.detail?.["size"] as { landed: unknown } | undefined;
  assert.equal(size?.landed, false, "the round counts nothing");
  assert.equal(w.effects.all().at(-1)?.detail?.["outcome"], "would-push");
  assert.deepEqual(w.posted(), []);
});

test("shadow mode: after the round the router plans nothing for the next event", async () => {
  const w = await ready();
  w.harness.mode = "shadow";
  // The first event opens the thread at this head, as it would have before the review.
  await w.harness.run(w.harness.jobFor("pr.opened", w.pr));
  await w.harness.store.supersedeQueued(THREAD, "test");
  w.agents.script(fixed());
  assert.equal((await run(w)).reason, "fix-shadowed");
  const next = await w.harness.run(w.harness.jobFor("pr.edited", w.pr));
  assert.equal(next.result, "done");
  assert.deepEqual(next.queued, []);
});

test("shadow mode: a head another notice already stands at still runs its fix once", async () => {
  const w = await ready();
  const head = w.head();
  w.harness.mode = "shadow";
  const target = { host: w.deps.forges.get(w.host.forgeId), repo: w.pr.repo };
  const terminal = { threadKey: THREAD, kind: "notice.terminal", key: head, head };
  await markDone(w.deps, target, terminal, { reason: "another-stop" });
  w.agents.script(fixed());
  assert.equal((await run(w)).reason, "fix-shadowed");
  assert.equal((await run(w)).reason, "already-shadowed");
  assert.equal(w.agents.calls.length, 1);

  // A trusted retry clears the terminal record, and the head may run again.
  await w.effects.clearHead(THREAD, "notice.terminal", head);
  w.agents.script(fixed());
  assert.equal((await run(w)).reason, "fix-shadowed");
  assert.equal(w.agents.calls.length, 2);
});

test("without a fixer, open findings end in one notice to a person", async () => {
  const w = await ready();
  w.agent.fixSettings = null;
  const outcome = await run(w);
  assert.equal(outcome.reason, "no-fixer");
  assert.equal(notices(outcome).length, 1);
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.equal(w.agents.calls.length, 0);
});

test("a gate that keeps asking for a fix where there is none is stopped with one notice", async () => {
  const w = world({ stages: { internal: "off", external: "off" } });
  const sent = () => createFixHandler(w.deps)(w.context(KIND, { reason: "checks-red" }));
  const first = await sent();
  assert.deepEqual(
    followUpKinds(first),
    ["run.merge"],
    "the check may have turned green meanwhile",
  );
  const second = await sent();
  assert.equal(second.reason, "nothing-to-fix");
  assert.deepEqual(followUpKinds(second), ["run.notice"]);
  assert.equal(w.agents.calls.length, 0);
});

test("the registered handler runs through the real job runner and stores the next step", async () => {
  const w = await ready();
  w.agents.script(fixed());
  const report = await w.harness.run(w.harness.jobFor(KIND, w.pr));
  assert.equal(report.result, "done");
  assert.equal(report.job.outcome?.reason, "fix-pushed");
  assert.deepEqual(
    report.queued.map((job) => [job.kind, job.payload["headSha"]]),
    [["run.internal-review", w.head()]],
  );
});

test("an agent that may read outside its checkout is not started, and the pull request is told once", async () => {
  const w = await ready();
  w.agent.readingRefusal = "public";
  const outcome = await run(w);
  assert.equal(outcome.reason, "agent-reads-outside");
  assert.deepEqual(
    notices(outcome).map((payload) => [payload["notice"], payload["reason"]]),
    [["config-invalid", "agent-reads-outside"]],
  );
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.equal(w.agents.calls.length, 0, "no agent");
});

for (const advice of ["Set the example setting.", undefined]) {
  const shown = advice === undefined ? "nothing the tool printed" : "the adapter's own sentence";
  test(`a run that failed is told with ${shown}`, async () => {
    const w = await ready();
    const failure = {
      class: "failed",
      detail: "printed by the tool",
      ...(advice && { advice }),
    } as const;
    const failed: ScriptedStep = () => ({ ok: false, failure, finalMessage: "" });
    w.agents.script(failed, failed);
    assert.equal((await run(w)).reason, "fix-unusable-retry");
    const [notice, ...more] = notices(await run(w));
    assert.equal(notice?.["notice"], "fix-failed");
    assert.equal(more.length, 0);
    const text = JSON.stringify(notice);
    assert.equal(text.includes("Set the example setting."), advice !== undefined);
    assert.ok(!text.includes("printed by the tool"));
  });
}

test("a failure on the merge queue's commit that the fixer leaves unchanged tells a person once", async () => {
  const w = world({ stages: { internal: "off", external: "off" } });
  await recordVerdict(w, "pass", []);
  const head = w.head();
  const removal = "2026-12-27T00:00:00.000Z";
  const finding = externalFindingId({ source: "check", id: `heavy@${removal}` });
  await w.effects.reserve(THREAD, QUEUE_FAILURE_ELSEWHERE_EFFECT, head, head);
  await w.effects.confirm(THREAD, QUEUE_FAILURE_ELSEWHERE_EFFECT, head, {
    batchSha: "b".repeat(40),
    removalAt: removal,
    told: false,
    checks: [
      {
        name: "heavy",
        url: "https://ci.example.test/77",
        pipelineId: "77",
        annotationsId: "5",
      },
    ],
  });
  w.host.addPipeline(
    w.pr.repo,
    { id: "77", key: "ci", ref: "queue", headSha: head, status: "completed" },
    "AssertionError: expected 3\n",
  );
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(
    fixed({
      dispositions: [{ finding, kind: "deferred", note: "The test passed here.", tracking: "#12" }],
    }),
  );
  // Not the job the queue's removal sent: another one may have replaced it.
  const outcome = await run(w, { headSha: head });

  assert.equal(outcome.reason, "findings-open");
  assert.deepEqual(
    notices(outcome).map((payload) => payload["reason"]),
    ["findings-open"],
  );
  const prompt = w.agents.calls[0]?.request.prompt ?? "";
  assert.match(prompt, /failed on the commit of the merge queue/u);
  assert.match(
    prompt,
    /or read them where you may run none/u,
    "an agent may be forbidden to run tests",
  );
  assert.match(prompt, /change nothing and defer this finding/u);
  assert.ok(w.host.callsTo("ci.failedLog").length > 0, "the log is read through the pipeline id");
  assert.equal(
    (await w.effects.get(THREAD, QUEUE_FAILURE_ELSEWHERE_EFFECT, head))?.detail?.["told"],
    true,
  );

  const again = await run(w, { source: "queue", headSha: head });
  assert.equal(again.reason, "findings-open");
  assert.equal(w.agents.calls.length, 1, "the same removal is not worked on again");
});

test("where another program merges, a round that left the merge queue's failure open goes to the look that knows the queue", async () => {
  const w = world({ stages: { internal: "off", external: "off" } });
  assert.ok(w.harness.settings !== null);
  w.harness.settings = { ...w.harness.settings, clearCheck: "hail/clear" };
  await recordVerdict(w, "pass", []);
  const head = w.head();
  const kind = QUEUE_FAILURE_ELSEWHERE_EFFECT;
  const removalAt = "2026-12-27T00:00:00.000Z";
  const row = { batchSha: "b".repeat(40), removalAt, checks: [{ name: "heavy" }] };
  await w.effects.reserve(THREAD, kind, head, head);
  await w.effects.confirm(THREAD, kind, head, { ...row, tried: false, told: false });
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  const finding = externalFindingId({ source: "check", id: `heavy@${removalAt}` });
  w.agents.script(
    fixed({ dispositions: [{ finding, kind: "deferred", note: "It passed.", tracking: "#12" }] }),
  );
  // The second job finds the round done. Neither tells anybody itself, and neither calls it told.
  for (const calls of [1, 1]) {
    const outcome = await run(w, { source: "queue", headSha: head });
    assert.equal(outcome.reason, "findings-open");
    assert.deepEqual(
      (outcome.followUps ?? []).map((job) => job.kind),
      ["run.review-check"],
    );
    assert.equal(w.agents.calls.length, calls);
    const detail = (await w.effects.get(THREAD, kind, head))?.detail;
    assert.deepEqual([detail?.["tried"], detail?.["told"]], [true, false]);
  }
});

test("a repository without a fixer records that the round for the merge queue's failure changed nothing", async () => {
  const w = world({ stages: { internal: "off", external: "off" } });
  await recordVerdict(w, "pass", []);
  const head = w.head();
  const kind = QUEUE_FAILURE_ELSEWHERE_EFFECT;
  const checks = [{ name: "heavy" }];
  const row = { batchSha: "b".repeat(40), removalAt: "2026-12-27T00:00:00.000Z" };
  await w.effects.reserve(THREAD, kind, head, head);
  await w.effects.confirm(THREAD, kind, head, { ...row, tried: false, told: false, checks });
  w.agent.fixSettings = null;
  const outcome = await run(w, { source: "queue", headSha: head });
  assert.equal(outcome.reason, "no-fixer");
  const detail = (await w.effects.get(THREAD, kind, head))?.detail;
  assert.deepEqual([detail?.["tried"], detail?.["told"]], [true, false]);
});

test("a finding answered again replaces the stored fact with the same key", () => {
  const fact = (key: string, finding: string) => ({
    key,
    finding,
    ground: "not-ours" as const,
    source: "vendor/ORIGIN.md",
    reason: "A copy.",
  });
  const previous = {
    keys: ["k1", "k2"],
    noChange: [fact("k1", "F1"), fact("k2", "F2")],
    answered: [],
  };
  const deferred = {
    key: "k1",
    finding: "F1",
    claimed: "deferred" as const,
    answer: "Deferred to #9.",
  };
  const detail = leftOpenDetail(previous, ["k1"], ["k1"], [], [deferred]);
  assert.deepEqual(detail["findings"], ["k1", "k2"]);
  assert.deepEqual(detail["noChange"], [fact("k2", "F2")]);
  assert.deepEqual(detail["answered"], [deferred]);

  // The same id on another key is another finding. A bare id does not drop the older fact.
  const other = {
    key: "k3",
    finding: "F1",
    claimed: "deferred" as const,
    answer: "Deferred to #8.",
  };
  const kept = leftOpenDetail(previous, ["k3"], ["F1"], [], [other]);
  assert.deepEqual(kept["noChange"], [fact("k1", "F1"), fact("k2", "F2")]);
  assert.deepEqual(kept["answered"], [other]);
});

test("a stored no-change is used only while its finding is still open, and a row without keys is unreadable", () => {
  const fact = (key: string, finding: string) => ({
    key,
    finding,
    ground: "not-ours" as const,
    source: "vendor/a.js",
    reason: "A copy.",
  });
  const detail = leftOpenDetail(null, ["k-old"], ["k-old"], [fact("k-old", "F1")], []);
  const stored = storedLeftOpen(detail);
  assert.ok(stored);
  assert.deepEqual(stillOpenFacts(stored, new Set(["k-new"])).noChange, []);
  assert.deepEqual(stillOpenFacts(stored, new Set(["k-old"])).noChange, [fact("k-old", "F1")]);
  assert.equal(
    storedLeftOpen({
      findings: ["k-old"],
      noChange: [{ finding: "F1", ground: "not-ours", source: "vendor/a.js", reason: "A copy." }],
    }),
    null,
  );
  assert.equal(
    storedLeftOpen({
      findings: ["k-old"],
      answered: [{ finding: "F1", claimed: "declined", answer: "Declined." }],
    }),
    null,
  );
});
