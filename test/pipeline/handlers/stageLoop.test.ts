import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import { FINISHED_EFFECT } from "../../../src/pipeline/handlers/finished.js";
import { gateHandler } from "../../../src/pipeline/handlers/gate.js";
import type { StageMode } from "../../../src/pipeline/handlers/deps.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";
import { createStatusCheckReviewer } from "../../../src/reviewers/statusCheck.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

// Runs the real handlers one after another, for every mix of stages, until
// nothing is queued. The rule under test: a pull request always ends at the
// merge step, in a wait with an expiry, or in exactly one notice.

const MODES: readonly StageMode[] = ["required", "advisory", "off"];
/** The merge modes, and `nobody`: a gate for which no merge executor is registered. */
const MERGES = ["manual", "direct", "queue", "auto-merge", "dry-run", "nobody"] as const;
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

/** A harness set up as composition would for this mix: nothing is configured for a stage that is off. */
function setUp(mix: Mix, extra: (h: StageHarness) => void = () => undefined): StageHarness {
  const { internal, external, fixer } = mix;
  const h = createStageHarness(
    { stages: { internal, external } },
    (own) => ({
      verdicts: own.agent.verdicts,
    }),
    (stage) => (mix.merge === "nobody" ? { "run.merge": () => gateHandler(stage()) } : {}),
  );
  h.gateConfig = {
    ...h.gateConfig,
    ...{ internalReview: internal, externalReview: external },
    ...{ allowUnreviewed: false, fixOnRedChecks: fixer },
  };
  h.mergeConfig = {
    ...h.mergeConfig,
    mode: mix.merge === "nobody" ? "manual" : mix.merge,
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
  h.agent.agents.script(
    () => ({ finalMessage: "no result block" }),
    () => ({ finalMessage: "still none" }),
  );
  extra(h);
  return h;
}

/** Opts a pull request in and runs every job until none is due. */
async function play(h: StageHarness, mix: Mix, event: Event, known?: PullRequest) {
  const pr = known ?? h.addOptedInPr();
  if (mix.merge === "queue") h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  const key = h.threadKey(pr.ref);
  const changes = event === "reviews ask for changes";
  if (mix.internal !== "off") {
    const finding = { id: "F1", severity: "MAJOR", title: "Off by one", body: "Stops early." };
    await h.agent.verdicts.record({
      ...{ threadKey: key, headSha: pr.headSha, source: "internal", cycle: 1 },
      verdict: changes ? "changes" : "pass",
      detail: { summary: "Read it.", findings: changes ? [finding] : [] },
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
  return { ...(await drain(h, key)), pr };
}

/** Runs every queued job of the thread, with the real handlers, until none is due. */
async function drain(h: StageHarness, key: string) {
  const ran: string[] = [];
  const reasons: string[] = [];
  for (;;) {
    const [job] = await h.store.list({ threadKey: key, states: ["queued"] });
    // Work for later (a queue entry looked at again) is an end of its own here.
    if (job === undefined || job.availableAt > h.clock.now()) break;
    assert.ok(ran.length < 15, `the loop does not end: ${ran.join(" > ")}`);
    const { kind, dedupeKey, payload } = job;
    const { job: ended } = await h.run({ kind, threadKey: key, dedupeKey, payload });
    ran.push(job.kind);
    reasons.push(ended.outcome?.reason ?? "none");
  }
  const count = (kind: string): number => ran.filter((name) => name === kind).length;
  return {
    ran,
    reasons,
    notices: count("run.notice"),
    /** The gate passed, so the merge step was reached. */
    merges: reasons.filter((reason) => reason === "gate-pass").length,
    finished: h.effects.all().filter((row) => row.kind === FINISHED_EFFECT).length,
    later: (await h.store.list({ threadKey: key, states: ["queued"] })).length,
    waits: await h.waits.list(key),
    agentRuns: h.agent.agents.calls.length,
    prompt: h.agent.agents.calls[0]?.request.prompt ?? "",
    writes: h.host.writes(),
  };
}

function endsOnce(end: Awaited<ReturnType<typeof play>>, mix: Mix): void {
  const trail = `${end.ran.join(" > ")} (${end.reasons.join(", ")})`;
  assert.equal(
    end.notices + end.finished + end.later + end.waits.length,
    1,
    `one end, not none or two: ${trail}`,
  );
  if (mix.internal === "off") assert.ok(!end.ran.includes("run.internal-review"), trail);
  if (mix.external === "off") assert.ok(!end.ran.includes("run.external-review"), trail);
}

describe("every mix of stages ends in the merge step, a wait or one notice", () => {
  for (const mix of MIXES) {
    const reviewed = mix.internal === "required" || mix.external === "required";
    const personMerges = ["manual", "dry-run", "nobody"].includes(mix.merge);
    const mayMerge = reviewed || personMerges;

    it(`${label(mix)}: all is well`, async () => {
      const h = setUp(mix);
      const end = await play(h, mix, "all is well");
      endsOnce(end, mix);
      assert.equal(end.merges, mayMerge ? 1 : 0, "without a required review only a person merges");
      assert.equal(end.agentRuns, 0);
      if (end.merges === 0) return;
      const sent = (op: string): number => end.writes.filter((call) => call.op === op).length;
      const told = () =>
        h.host.writes().filter(({ args }) => String(args[1]).includes("merge-ready")).length;
      assert.equal(sent("prs.merge"), mix.merge === "direct" ? 1 : 0);
      assert.equal(sent("mergeQueue.enqueue"), mix.merge === "queue" ? 1 : 0);
      assert.equal(end.later, mix.merge === "queue" ? 1 : 0, "the queue entry is followed");
      // No forge can be asked to arm auto-merge yet: people are told that nothing was merged.
      assert.equal(end.notices, mix.merge === "auto-merge" ? 1 : 0);
      assert.equal(told(), mix.merge === "manual" || mix.merge === "nobody" ? 1 : 0);
      if (!personMerges) return;
      // The same event once more: the gate looks again, no review starts and nobody is told twice.
      const before = h.host.writes().length;
      await h.store.enqueue(h.jobFor("pr.labeled", end.pr.ref, {}, "again"));
      const again = await drain(h, h.threadKey(end.pr.ref));
      const gate = end.ran.filter((kind) => kind === "run.merge");
      assert.deepEqual(again.ran, ["pr.labeled", ...gate]);
      assert.equal(h.host.writes().length, before);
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
