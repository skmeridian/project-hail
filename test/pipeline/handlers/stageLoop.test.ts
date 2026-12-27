import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import { gateHandler } from "../../../src/pipeline/handlers/gate.js";
import type { StageMode } from "../../../src/pipeline/handlers/deps.js";
import { createCommentSummonedReviewer } from "../../../src/reviewers/commentSummoned.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";
import { createStatusCheckReviewer } from "../../../src/reviewers/statusCheck.js";
import { answer } from "./agentFakes.js";
import type { ScriptedStep } from "./agentFakes.js";
import { MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

// Runs the real handlers one after another, for every mix of stages, until
// nothing is queued. The rule under test: a pull request always ends at the
// merge step, in a wait with an expiry, or in exactly one notice.

const MODES: readonly StageMode[] = ["required", "advisory", "off"];
const MERGES = ["manual", "direct", "queue"] as const;
type Merge = (typeof MERGES)[number];
type Event = "all is well" | "reviews ask for changes" | "a required check fails";

interface Mix {
  readonly internal: StageMode;
  readonly external: StageMode;
  readonly fixer: boolean;
  readonly merge: Merge;
}

const MIXES: readonly Mix[] = MODES.flatMap((internal) =>
  MODES.flatMap((external) =>
    [true, false].flatMap((fixer) => MERGES.map((merge) => ({ internal, external, fixer, merge }))),
  ),
);
const label = (mix: Mix): string =>
  `internal ${mix.internal}, external ${mix.external}, fixer ${mix.fixer ? "on" : "off"}, merge ${mix.merge}`;

const USELESS: readonly ScriptedStep[] = [
  () => ({ finalMessage: "no result block" }),
  () => ({ finalMessage: "still none" }),
];

/** A harness set up as composition would for this mix: nothing is configured for a stage that is off. */
function setUp(
  mix: Mix,
  extra: (h: StageHarness) => void = () => undefined,
  steps: readonly ScriptedStep[] = USELESS,
): StageHarness {
  const { internal, external, fixer } = mix;
  const h = createStageHarness(
    { stages: { internal, external } },
    (own) => ({ verdicts: own.agent.verdicts }),
    (stage) => ({
      "run.merge": () =>
        gateHandler(stage(), () =>
          Promise.resolve({ kind: "done", reason: "merge-step", summary: "the executor's part" }),
        ),
    }),
  );
  h.gateConfig = {
    ...h.gateConfig,
    ...{ internalReview: internal, externalReview: external },
    ...{ allowUnreviewed: false, fixOnRedChecks: fixer },
  };
  h.mergeConfig = {
    ...h.mergeConfig,
    mode: mix.merge,
    allowUnreviewed: false,
    externalReviewRequired: external === "required",
  };
  const { settings } = h.agent;
  assert.ok(settings);
  const review = internal === "off" ? null : settings.review;
  h.agent.settings = { ...settings, review, advisoryFindings: "fix" };
  if (!fixer) h.agent.fixSettings = null;
  if (external !== "off") {
    const reviewer = createStatusCheckReviewer({
      kind: "status-check",
      id: "second",
      check: "second-opinion",
      source: "app-77",
      policy: {
        maxSummonsPerHead: 1,
        silenceMinutes: 0,
        summonIdentity: "bot",
        autoReviewsOnPush: false,
        allowTimeBoundApproval: false,
      },
    });
    h.setup = {
      chain: { mode: "all", reviewers: [reviewer.id] },
      reviewers: createReviewerRegistry([reviewer]),
      waitMs: 3_600_000,
    };
  }
  // A fixer that runs hands back nothing usable: the round is spent and the loop has to end.
  h.agent.agents.script(...steps);
  extra(h);
  return h;
}

/** Opts a pull request in and runs every job until none is due. */
async function play(h: StageHarness, mix: Mix, event: Event, known?: PullRequest) {
  const pr = known ?? h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  const changes = event === "reviews ask for changes";
  if (mix.internal !== "off") {
    const finding = { id: "F1", severity: "MAJOR", title: "Off by one", body: "Stops early." };
    await h.agent.verdicts.record({
      ...{ threadKey: key, headSha: pr.headSha, source: "internal", cycle: 1 },
      verdict: changes ? "changes" : "pass",
      detail: { summary: "Read it.", findings: changes ? [finding] : [], ...ON_MAIN },
    });
  }
  if (mix.external !== "off") {
    h.host.setCheck(pr.ref.repo, pr.headSha, {
      ...{ name: "second-opinion", sourceId: "app-77", headSha: pr.headSha },
      ...{ status: "completed", conclusion: changes ? "failure" : "success" },
    });
  }
  if (event === "a required check fails") {
    h.world.checks = "red";
    h.agent.failingChecks = [{ name: "build" }];
  }
  await h.store.enqueue(h.jobFor("pr.labeled", pr.ref));
  const { ran, reasons } = await rest(h, key);
  const count = (kind: string): number => ran.filter((name) => name === kind).length;
  return {
    ran,
    reasons,
    notices: count("run.notice"),
    merges: reasons.filter((reason) => reason === "merge-step").length,
    waits: await h.waits.list(key),
    agentRuns: h.agent.agents.calls.length,
    prompt: h.agent.agents.calls[0]?.request.prompt ?? "",
    writes: h.host.writes(),
  };
}

/** Runs what is queued for the thread until nothing is. */
async function rest(h: StageHarness, key: string): Promise<{ ran: string[]; reasons: string[] }> {
  const ran: string[] = [];
  const reasons: string[] = [];
  for (;;) {
    const [job] = await h.store.list({ threadKey: key, states: ["queued"] });
    if (job === undefined) break;
    assert.ok(ran.length < 15, `the loop does not end: ${ran.join(" > ")}`);
    const { kind, dedupeKey, payload } = job;
    const { job: ended } = await h.run({ kind, threadKey: key, dedupeKey, payload });
    ran.push(job.kind);
    reasons.push(ended.outcome?.reason ?? "none");
  }
  return { ran, reasons };
}

function endsOnce(end: Awaited<ReturnType<typeof play>>, mix: Mix): void {
  const trail = `${end.ran.join(" > ")} (${end.reasons.join(", ")})`;
  assert.equal(
    end.notices + end.merges + end.waits.length,
    1,
    `one end, not none or two: ${trail}`,
  );
  if (mix.internal === "off") assert.ok(!end.ran.includes("run.internal-review"), trail);
  if (mix.external === "off") assert.ok(!end.ran.includes("run.external-review"), trail);
}

describe("every mix of stages ends in the merge step, a wait or one notice", () => {
  for (const mix of MIXES) {
    const reviewed = mix.internal === "required" || mix.external === "required";
    const mayMerge = reviewed || mix.merge === "manual";

    it(`${label(mix)}: all is well`, async () => {
      const end = await play(setUp(mix), mix, "all is well");
      endsOnce(end, mix);
      assert.equal(end.merges, mayMerge ? 1 : 0, "without a required review only a person merges");
      assert.equal(end.agentRuns, 0);
    });

    it(`${label(mix)}: the reviews ask for changes`, async () => {
      const end = await play(setUp(mix), mix, "reviews ask for changes");
      endsOnce(end, mix);
      if (!reviewed) {
        // An advisory internal finding is offered to the fixer once; here that run gives no result.
        const offered = mix.internal === "advisory" && mix.fixer;
        assert.equal(end.agentRuns > 0, offered);
        const merges = mayMerge && !offered ? 1 : 0;
        assert.equal(end.merges, merges, "an advisory review blocks nothing");
        return;
      }
      assert.equal(end.merges, 0);
      assert.equal(end.agentRuns > 0, mix.fixer);
      assert.equal(end.reasons.includes("no-fixer"), !mix.fixer, "a person is told");
    });

    it(`${label(mix)}: a required check fails`, async () => {
      const end = await play(setUp(mix), mix, "a required check fails");
      endsOnce(end, mix);
      assert.equal(end.merges, 0);
      assert.equal(end.agentRuns > 0, mix.fixer && mayMerge);
      if (mix.fixer && mayMerge) assert.match(end.prompt, /Required check "build" failed/u);
    });
  }
});

describe("in shadow mode every pull request that stops has a row that says why", () => {
  const events: readonly Event[] = ["reviews ask for changes", "a required check fails"];
  for (const mix of MIXES.filter(({ merge }) => merge === "direct")) {
    it(label(mix), async () => {
      for (const event of events) {
        const h = setUp(mix, (own) => (own.mode = "shadow"));
        const end = await play(h, mix, event);
        endsOnce(end, mix);
        assert.deepEqual(end.writes, []);
        const rows = [...h.shadowDecisions.rows.values()];
        if (end.notices === 0) continue;
        assert.equal(rows.length, 1, `${event}: ${end.reasons.join(", ")}`);
        assert.ok(["would-not-merge", "undecided"].includes(rows[0]?.outcome ?? ""));
        assert.ok(end.reasons.includes(rows[0]?.notice?.reason ?? "none"));
      }
    });
  }
});

describe("the findings of an advisory external review that the repository has fixed", () => {
  const mix: Mix = { internal: "required", external: "advisory", fixer: true, merge: "manual" };
  const reader = { login: "second-reader[bot]", id: "9100", isBot: true };
  const reviewed = (): StageHarness => {
    const h = setUp(mix, undefined, []);
    assert.ok(h.settings);
    h.settings = {
      ...h.settings,
      ...{ fixesAdvisory: true, externalReviewerIds: [reader.id] },
      ...{ reviewCheck: "hail/review", clearCheck: "hail/clear" },
    };
    const reviewer = createCommentSummonedReviewer({
      ...{ kind: "comment-summoned", id: "second" },
      actors: [{ id: reader.id, login: reader.login, bot: true }],
      summon: { comment: "/second review", marker: "hidden" },
      approved: { in: ["comment"], match: "looks good", commit: "commit ([0-9a-f]{7,40})" },
      changes: { unresolvedThreads: true, changesRequestedReviews: true },
      declined: [],
      policy: {
        ...{ maxSummonsPerHead: 1, silenceMinutes: 20, summonIdentity: "bot" },
        ...{ autoReviewsOnPush: true, allowTimeBoundApproval: false },
      },
    });
    h.setup = {
      chain: { mode: "all", reviewers: [reviewer.id] },
      reviewers: createReviewerRegistry([reviewer]),
      waitMs: 1_200_000,
    };
    return h;
  };

  it("are answered once; one that the fixer leaves stays open, and one notice tells a person", async () => {
    const h = reviewed();
    const pr = h.addOptedInPr();
    h.agent.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: pr.headSha };
    const thread = h.host.addThread(pr.ref, { author: reader });
    h.agent.agents.script(
      answer((request) => ({
        ...{ summary: "Answered.", startHead: request.headSha, commits: [], evidence: [] },
        dispositions: [
          {
            finding: thread.id,
            kind: "deferred",
            note: "It is meant to be so.",
            tracking: "follow-up",
          },
        ],
        threadReplies: [{ threadId: thread.id, body: "It is meant to be so.", resolves: false }],
      })),
    );
    const end = await play(h, mix, "all is well", pr);
    const trail = `${end.ran.join(" > ")} (${end.reasons.join(", ")})`;
    assert.equal(end.agentRuns, 1, trail);
    assert.deepEqual([end.notices, end.merges], [1, 0], trail);
    assert.ok(end.reasons.includes("threads-unresolved"), trail);
    const [now] = await h.host.threads.list(pr.ref);
    assert.equal(now?.resolved, false);
    assert.equal(now.replies.length, 1, "the fixer's reason stands in the thread");

    // The other merger still sees a success, so a later conflict is settled although Hail has stopped.
    h.host.setMergeability(pr.ref, { conflicts: "conflicting", hostVerdict: "blocked" });
    h.clock.advance(10 * 60_000);
    const { queued } = await h.run(h.jobFor("run.review-check", pr.ref, {}, "regular"));
    assert.deepEqual(
      queued.map(({ kind }) => kind),
      ["run.resolve-conflict"],
    );
  });

  it("get their round again on a retry when a budget had refused it", async () => {
    const h = reviewed();
    const pr = h.addOptedInPr();
    h.host.addThread(pr.ref, { author: reader });
    h.agent.budget.refuse = true;
    const refused = await play(h, mix, "all is well", pr);
    const trail = `${refused.ran.join(" > ")} (${refused.reasons.join(", ")})`;
    assert.equal(refused.agentRuns, 0, trail);
    assert.ok(refused.reasons.includes("budget-exhausted"), trail);
    assert.equal(refused.notices, 1, trail);

    // The notice says: raise the budget, then retry.
    h.agent.budget.refuse = false;
    h.clock.advance(60_000);
    const { id } = h.host.addComment({ kind: "pr", ...pr.ref }, MONA, "bot:retry");
    await h.store.enqueue(h.jobFor("comment", pr.ref, { commentId: id }, id));
    const again = await rest(h, h.threadKey(pr.ref));
    assert.ok(again.ran.includes("run.fixer"), again.ran.join(" > "));
    assert.ok(h.agent.agents.calls.length > 0, "the fixer ran");
  });
});

describe("with both reviews off every other protection holds", () => {
  const mix: Mix = { internal: "off", external: "off", fixer: true, merge: "manual" };
  const RED = "a required check fails";

  it("a hold, a found secret and a spent budget each stop the merge step", async () => {
    const cases: [string, (h: StageHarness) => void][] = [
      ["secret", (h) => (h.world.secrets = "blocked")],
      ["vulnerability", (h) => (h.world.vulnerabilities = "blocked")],
      ["budget", (h) => (h.world.budgetStopped = true)],
    ];
    for (const [name, change] of cases) {
      const end = await play(setUp(mix, change), mix, "all is well");
      assert.equal(end.merges, 0, name);
      endsOnce(end, mix);
    }
    const h = setUp(mix);
    const pr = h.addOptedInPr();
    const key = h.threadKey(pr.ref);
    await h.holds.place(key, "c1", "wait for alice", { id: "u-mona", login: "mona" });
    const held = await play(h, mix, "all is well", pr);
    assert.equal(held.merges, 0, "hold");
    endsOnce(held, mix);
  });

  it("no consent: nothing runs and nothing is written", async () => {
    const h = setUp(mix);
    const refuse = h.settings;
    assert.ok(refuse);
    h.settings = { ...refuse, consent: { mode: "label", label: "another-label" } };
    const end = await play(h, mix, RED);
    assert.equal(end.agentRuns + end.merges + end.notices + end.writes.length, 0);
  });

  it("the round limit stops the fixer before it runs, with one notice", async () => {
    const h = setUp(mix);
    h.governor = ({ step }) =>
      step === "fix"
        ? { action: "stop", reason: "max-rounds", detail: "The limit of rounds is reached." }
        : { action: "continue" };
    const end = await play(h, mix, RED);
    endsOnce(end, mix);
    assert.equal(end.agentRuns, 0);
    assert.equal(end.notices, 1);
  });

  it("shadow mode writes nothing", async () => {
    const h = setUp(mix);
    h.mode = "shadow";
    const end = await play(h, mix, RED);
    assert.deepEqual(end.writes, []);
  });
});
