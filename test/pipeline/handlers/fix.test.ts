import assert from "node:assert/strict";
import { test } from "node:test";

import { RunnersPausedError, TransientError } from "../../../src/core/types.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import {
  claimForThread,
  findingsOfThread,
  renderThreadReply,
} from "../../../src/pipeline/handlers/fixAfter.js";
import type { JudgedClaim } from "../../../src/pipeline/handlers/fixAfter.js";
import type { FixPushOutcome } from "../../../src/pipeline/handlers/fixPorts.js";
import type { NoncedRunRequest } from "../../../src/pipeline/handlers/ports.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import type { Finding } from "../../../src/pipeline/types.js";
import { formatMarker } from "../../../src/util/markers.js";
import { THREAD, answer, fails, fakeRunner, followUpKinds, notices, world } from "./support.js";
import type { ScriptedStep, World, WorldOptions } from "./support.js";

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
      { finding: "F1", kind: "fixed", sha: COMMIT, test: "test/widget.test.ts" },
    ],
    evidence: [{ command: "pnpm test", outcome: "passed" }],
    threadReplies: seed.threadReplies ?? [],
  }));
}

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
    detail: verdictDetail("Problems found.", verdict === "changes" ? findings : [], false),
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

function run(w: World) {
  return createFixHandler(w.deps)(w.context(KIND));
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
});

test("the fixer is handed the findings and the starting commit, as data and host values", async () => {
  const w = await ready();
  w.host.addThread(w.pr, { body: "Please rename this." });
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
      assert.equal(w.fixCheckouts.calls.includes("preserve"), item.preserved);
      assert.deepEqual(w.posted(), [], "nothing is posted for a fix that was not pushed");
      assert.equal(w.fixCheckouts.released, 1);
    });
  }
  await t.test("an unknown outcome is retried from a fresh read, never guessed", async () => {
    const w = await ready();
    w.fixCheckouts.pushOutcome = { kind: "unknown" };
    w.agents.script(fixed());
    await assert.rejects(run(w), TransientError);
    assert.equal(w.fixCheckouts.released, 1);
    assert.deepEqual(w.posted(), []);
  });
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
  w.agents.script(fixed());
  await run(w);
  assert.deepEqual(
    w.governor.states.map((state) => [state.step, state.threadKey, state.cycle]),
    [["fix", THREAD, 0]],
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
  assert.equal(w.governor.states[1]?.head, w.head());
  assert.equal(w.agents.calls.length, 1, "a parked round calls no model");
  assert.equal(notices(parked).length, 1);
  const waits = await w.waits();
  assert.equal(waits.length, 1);
  assert.equal(waits[0]?.expiresAt?.getTime(), until.getTime());
});

test("rules decide before the model is called", async (t) => {
  await t.test("a fork is never pushed to: one notice, no run", async () => {
    const w = await ready({ headIsFork: true });
    const outcome = await run(w);
    assert.equal(w.agents.calls.length, 0);
    assert.equal(notices(outcome)[0]?.["reason"], "fork-head");
    assert.equal(notices(outcome).length, 1);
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

test("after a fix the next job is the first enabled stage", async (t) => {
  const cases = [
    { internal: "required", external: "required", next: "run.internal-review" },
    { internal: "advisory", external: "off", next: "run.internal-review" },
  ] as const;
  for (const item of cases) {
    await t.test(`${item.internal}/${item.external}`, async () => {
      const w = await ready({ stages: { internal: item.internal, external: item.external } });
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
      const thread = w.host.addThread(w.pr);
      w.agents.script(fixed({ threadReplies: reply(thread.id) }));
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
      const thread = w.host.addThread(w.pr);
      w.fixCheckouts.observation = {
        shaOnBranch: true,
        testExists: true,
        run: { kind: "failed", testsRun: 2 },
      };
      w.agents.script(fixed({ threadReplies: reply(thread.id) }));
      await run(w);
      const [after] = w.host.peekThreads(w.pr);
      assert.equal(after?.resolved, false);
      assert.equal(after?.replies.length, 1);
      assert.match(w.posted()[0] ?? "", /F1: claimed fixed, refuted \(test-failed\)/u);
    },
  );

  await t.test("a claim the host could not measure is not verified", async () => {
    const w = await ready();
    const thread = w.host.addThread(w.pr);
    w.fixCheckouts.observation = new Error("the test runner did not start");
    w.agents.script(fixed({ threadReplies: reply(thread.id) }));
    await run(w);
    assert.equal(w.host.peekThreads(w.pr)[0]?.resolved, false);
  });

  await t.test("a thread the host may not resolve stays open", async () => {
    const w = await ready();
    const thread = w.host.addThread(w.pr, { author: { login: "external-reviewer", id: "u-ext" } });
    w.agents.script(fixed({ threadReplies: reply(thread.id) }));
    await run(w);
    const [after] = w.host.peekThreads(w.pr);
    assert.equal(after?.resolved, false);
    assert.equal(after?.replies.length, 1);
  });

  await t.test("a decline without a trusted instruction closes nothing", async () => {
    const w = await ready();
    const thread = w.host.addThread(w.pr);
    w.agents.script(
      fixed({
        dispositions: [{ finding: "F1", kind: "declined", reason: "By design.", specRef: "S-1" }],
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
      const thread = w.host.addThread(w.pr);
      w.fixCheckouts.onPushed = (head) => {
        w.host.pushHead(w.pr, head);
        w.revokeConsent();
      };
      w.agents.script(fixed({ threadReplies: reply(thread.id) }));
      const outcome = await run(w);
      assert.equal(outcome.reason, "no-consent");
      assert.equal(w.host.peekThreads(w.pr)[0]?.replies.length, 0);
      assert.deepEqual(w.posted(), []);
    },
  );
});

test("a thread rests on its own findings and on no other", () => {
  const claim = (finding: string, judgement: JudgedClaim["judgement"]): JudgedClaim => ({
    finding,
    claimed: "fixed",
    judgement,
  });
  const placed = [
    { id: "F1", file: "src/widget.ts", line: 2 },
    { id: "F2", file: "src/widget.ts", line: 40 },
    { id: "F3", file: "src/other.ts", line: 2 },
    { id: "F4" },
  ];
  assert.deepEqual(findingsOfThread({ path: "src/widget.ts", line: 1 }, placed), ["F1"]);
  assert.deepEqual(findingsOfThread({ path: "src/widget.ts", line: null }, placed), []);
  assert.deepEqual(findingsOfThread({ path: null, line: 1 }, placed), []);

  const judged = [claim("F1", "verified"), claim("F2", "deferred"), claim("F3", "refuted")];
  assert.equal(claimForThread(["F1"], judged), "verified");
  assert.equal(claimForThread(["F2"], judged), null, "a deferred finding closes nothing");
  assert.equal(claimForThread(["F1", "F2"], judged), null);
  assert.equal(claimForThread(["F1", "F3"], judged), "refuted");
  assert.equal(claimForThread(["F9"], judged), null, "an unanswered finding closes nothing");
  assert.equal(claimForThread([], judged), null, "another finding's fix never counts");
  assert.equal(claimForThread(["F1"], [claim("F1", "infra-error")]), "infra-error");
  assert.equal(claimForThread(["F1"], [claim("F1", "accepted")]), "accepted");
  assert.equal(claimForThread(["F1"], [claim("F1", "rejected")]), "refuted");
});

test("a verified fix resolves only the thread of its own finding", async () => {
  const w = await ready({
    findings: [
      F1,
      {
        id: "F2",
        severity: "MAJOR",
        title: "Leak",
        body: "Never closed.",
        file: "src/pool.ts",
        line: 9,
      },
    ],
  });
  const own = w.host.addThread(w.pr, { path: "src/widget.ts", line: 2 });
  const deferred = w.host.addThread(w.pr, { path: "src/pool.ts", line: 9 });
  const unrelated = w.host.addThread(w.pr, { path: "docs/guide.md", line: 3 });
  w.agents.script(
    fixed({
      dispositions: [
        { finding: "F1", kind: "fixed", sha: COMMIT },
        { finding: "F2", kind: "deferred", note: "Larger change.", tracking: "follow-up" },
      ],
      threadReplies: [own, deferred, unrelated].map((thread) => ({
        threadId: thread.id,
        body: "Done.",
        resolves: true,
      })),
    }),
  );
  await run(w);

  const after = new Map(w.host.peekThreads(w.pr).map((thread) => [thread.id, thread]));
  assert.equal(after.get(own.id)?.resolved, true);
  assert.equal(after.get(deferred.id)?.resolved, false, "a deferred finding's thread stays open");
  assert.equal(after.get(unrelated.id)?.resolved, false, "no finding maps to it");
  assert.match(
    after.get(own.id)?.replies[0]?.body ?? "",
    /^\*\*Hail:\*\* F1: claimed fixed, verified\./u,
  );
  assert.match(after.get(deferred.id)?.replies[0]?.body ?? "", /F2: claimed deferred, deferred/u);
  assert.match(after.get(unrelated.id)?.replies[0]?.body ?? "", /no finding of the last review/u);
});

test("a reply whose outcome is unknown is found again by its marker, not by its exact text", async () => {
  const w = await ready();
  const newHead = "1".repeat(40);
  const thread = w.host.addThread(w.pr, { path: "src/widget.ts", line: 2 });
  // An earlier attempt reached the forge, which stored the text its own way; the ledger never saw it confirmed.
  const marker = formatMarker("hail", "fix-reply", { head: newHead, thread: thread.id });
  await w.host.threads.reply(w.pr, thread.id, `Stored its own way.\n\n${marker}`);
  w.effects.seed(THREAD, "thread-reply", `${newHead}:${thread.id}`, "attempted", newHead);
  w.agents.script(
    fixed({ threadReplies: [{ threadId: thread.id, body: "Renamed.", resolves: true }] }),
  );
  await run(w);

  const [after] = w.host.peekThreads(w.pr);
  assert.equal(after?.replies.length, 1, "the reply is not posted a second time");
  assert.equal(after?.resolved, true, "and it counts as published");
});

test("a reply carries a hidden marker naming the head and the thread", () => {
  const judged: JudgedClaim[] = [{ finding: "F1", claimed: "fixed", judgement: "verified" }];
  const settings = { markerNamespace: "hail", commandTags: ["bot:fix"] };
  const body = renderThreadReply(
    { threadId: "thread-1", body: "Renamed. bot:fix" },
    judged,
    "a".repeat(40),
    settings,
  );
  assert.ok(body.startsWith("**Hail:** F1: claimed fixed, verified."));
  assert.ok(
    body.includes(formatMarker("hail", "fix-reply", { head: "a".repeat(40), thread: "thread-1" })),
  );
  const bare = renderThreadReply({ threadId: "thread-1", body: "x" }, [], "a".repeat(40), {
    ...settings,
    markerNamespace: null,
  });
  assert.doesNotMatch(bare, /<!--/u);
});

test("a run that pushed nothing is not a fix round; a push is", async () => {
  const refused = await ready();
  refused.fixCheckouts.pushOutcome = {
    kind: "refused",
    violations: [{ rule: "protected-path", action: "needs-human" }],
  };
  refused.agents.script(fixed());
  const head = refused.head();
  await run(refused);
  assert.equal(await refused.steps.read({ threadKey: THREAD, headSha: head, step: "fix-run" }), 0);

  const pushed = await ready();
  const start = pushed.head();
  await pushed.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
  pushed.agents.script(fixed());
  await run(pushed);
  assert.equal(await pushed.steps.read({ threadKey: THREAD, headSha: start, step: "fix-run" }), 1);
  assert.equal((await pushed.harness.threads.get(THREAD))?.cycle, 1, "the round is handed back");
});

test("declining or deferring every finding is a finished round with nothing to push", async () => {
  const w = await ready();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: w.head() };
  await w.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
  const head = w.head();
  w.agents.script(
    fixed({
      dispositions: [
        { finding: "F1", kind: "deferred", note: "Needs a design.", tracking: "follow-up" },
      ],
    }),
  );
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-answered");
  assert.equal(notices(outcome).length, 0, "a success, not a stop");
  assert.deepEqual(followUpKinds(outcome), ["run.external-review"]);
  assert.equal(outcome.followUps?.[0]?.payload["headSha"], head);
  assert.equal(w.head(), head);
  assert.equal(await w.steps.read({ threadKey: THREAD, headSha: head, step: "fix-run" }), 1);
  assert.equal((await w.harness.threads.get(THREAD))?.cycle, 1);
  assert.match(w.posted()[0] ?? "", /nothing to push/u);
  assert.match(w.posted()[0] ?? "", /F1: claimed deferred, deferred/u);
});

test("shadow mode: every step runs as a held-back effect; nothing is pushed, posted or resolved", async () => {
  const w = await ready();
  const thread = w.host.addThread(w.pr, { path: "src/widget.ts", line: 2 });
  await w.harness.threads.ensure(THREAD, "octo-org/widgets", 7);
  const before = w.head();
  w.harness.mode = "shadow";
  w.agents.script(
    fixed({ threadReplies: [{ threadId: thread.id, body: "Renamed.", resolves: true }] }),
  );
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-shadowed");
  assert.equal(w.agents.calls.length, 1);
  assert.deepEqual(
    w.fixCheckouts.calls,
    ["commitLeftovers", "pendingDiff", "push:dry-run", "observeClaim"],
    "the claim check runs against the local head",
  );
  assert.equal(w.head(), before);
  assert.deepEqual(w.posted(), []);
  const [after] = w.host.peekThreads(w.pr);
  assert.equal(after?.replies.length, 0);
  assert.equal(after?.resolved, false);
  assert.deepEqual(outcome.followUps ?? [], [], "the head never moved: nothing is queued at it");
  assert.deepEqual(
    w.log.events
      .filter((event) => event.name === "effect.would")
      .map((event) => event.fields["op"]),
    ["git.push", "threads.reply", "threads.setResolved", "comments.post"],
  );
  assert.equal((await w.harness.threads.get(THREAD))?.cycle, 0, "a shadow run is not a round");
  assert.equal(await w.steps.read({ threadKey: THREAD, headSha: before, step: "fix-run" }), 0);
  assert.equal(w.fixCheckouts.released, 1);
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
  const outcome = await run(w);
  assert.equal(outcome.reason, "not-owned");
  assert.ok(!w.fixCheckouts.calls.some((call) => call.startsWith("push")));
  assert.deepEqual(w.posted(), []);
  assert.ok(w.fixCheckouts.calls.includes("preserve"));
});

test("a repository with no fixer configured runs nothing", async () => {
  const w = await ready();
  w.agent.fixSettings = null;
  const outcome = await run(w);
  assert.equal(outcome.reason, "repo-not-configured");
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
