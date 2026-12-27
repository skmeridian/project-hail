import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JobKind } from "../../../src/core/types.js";
import type { Actor, PullRequest } from "../../../src/forge/types.js";
import { BASE_SEEN_EFFECT } from "../../../src/pipeline/handlers/baseSeen.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { REVIEW_LOOK_MS } from "../../../src/pipeline/handlers/reviewLook.js";
import { createCommentSummonedReviewer } from "../../../src/reviewers/commentSummoned.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { BOT } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const HELPER = { login: "review-helper[bot]", id: "9001", isBot: true };
const NAME = "hail/review";
const LOOK: JobKind = "run.review-check";

/** The one external reviewer: it approves in a comment and asks for changes with an open thread. */
const helper = createCommentSummonedReviewer({
  kind: "comment-summoned",
  id: "helper",
  actors: [{ id: HELPER.id, login: HELPER.login, bot: true }],
  summon: { comment: "/review-helper review", marker: "hidden" },
  approved: { in: ["comment"], match: "looks good", commit: "commit ([0-9a-f]{7,40})" },
  changes: { unresolvedThreads: true, changesRequestedReviews: true },
  declined: [],
  policy: {
    ...{ maxSummonsPerHead: 2, silenceMinutes: 20, summonIdentity: "bot" },
    ...{ autoReviewsOnPush: false, allowTimeBoundApproval: false },
  },
});

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  run(kind: JobKind, payload?: Record<string, string>): Promise<RunReport>;
  /** The external reviewer asks for changes at the commit it approved. */
  object(): string;
  /** The queued looks at the check. */
  looks(): Promise<Job[]>;
  /** The states Hail published, in order; every one is checked to be at the head. */
  published(): string[];
}

/** Both reviews passed at the head, and the gate has just looked at it in `world`. */
async function passed(
  world: Partial<StageHarness["world"]> = {},
  options: { readonly reviewCheck?: string; readonly external?: "required" | "advisory" } = {
    reviewCheck: NAME,
  },
): Promise<Scene> {
  const { external = "required", ...settings } = options;
  const h = createStageHarness({ stages: { internal: "required", external }, settings });
  h.gateConfig = { ...h.gateConfig, internalReview: "required", externalReview: external };
  h.setup = {
    chain: { mode: "all", reviewers: [helper.id] },
    reviewers: createReviewerRegistry([helper]),
    waitMs: 7_200_000,
  };
  Object.assign(h.world, world);
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  let events = 0;
  const run = (kind: JobKind, payload = {}): Promise<RunReport> => {
    events += 1;
    return h.run(h.jobFor(kind, pr.ref, payload, `t${String(events)}`));
  };
  await run("pr.labeled");
  await h.store.supersedeQueued(key, "test");
  await h.verdicts.record({
    ...{ threadKey: key, headSha: pr.headSha, source: "internal", verdict: "pass" },
    ...{ cycle: 1, detail: ON_MAIN },
  });
  await run("run.external-review");
  h.clock.advance(60_000);
  h.host.addComment({ kind: "pr", ...pr.ref }, HELPER, `looks good at commit ${pr.headSha}`);
  await run("run.external-review");
  await h.store.supersedeQueued(key, "test");
  await run("run.merge");
  h.clock.advance(60_000);
  return {
    ...{ h, pr, key, run },
    object: () =>
      h.host.addThread(pr.ref, { author: HELPER, body: "Null check missing", line: 7 }).id,
    looks: async () =>
      (await h.store.list({ threadKey: key, states: ["queued"] })).filter((j) => j.kind === LOOK),
    published: () =>
      h.host.callsTo("checks.publishOwn").map(({ args }) => {
        const { state, sha } = args[1] as { state: string; sha: string };
        assert.equal(sha, pr.headSha);
        return state;
      }),
  };
}

/** Runs the queued look, as a worker does when it is due. */
async function look(s: Scene): Promise<RunReport> {
  const [job, ...more] = await s.looks();
  assert.ok(job !== undefined, "a look is queued");
  assert.deepEqual(more, []);
  s.h.clock.advance(Math.max(0, job.availableAt.getTime() - s.h.clock.now().getTime()));
  const { kind, threadKey, dedupeKey, payload } = job;
  return s.h.run({ kind, threadKey, dedupeKey, payload });
}

describe("an external answer after the check was published as passed", () => {
  it("takes the pass back after a review, whatever the gate did with it", async () => {
    const scenes: Readonly<Record<string, Partial<StageHarness["world"]>>> = {
      "the gate passed": {},
      "the gate waits for checks": { checks: "pending" },
      "a person was told a stop": { secrets: "blocked" },
    };
    for (const [name, world] of Object.entries(scenes)) {
      const s = await passed(world);
      assert.deepEqual(s.published(), ["success"], name);
      if (world.secrets !== undefined) {
        const [notice] = (await s.h.store.list({ threadKey: s.key, states: ["queued"] })).filter(
          ({ kind }) => kind === "run.notice",
        );
        assert.ok(notice !== undefined, name);
        const { kind, threadKey, dedupeKey, payload } = notice;
        await s.h.run({ kind, threadKey, dedupeKey, payload });
        const told = await s.h.effects.get(s.key, TERMINAL_NOTICE_EFFECT, s.pr.headSha);
        assert.equal(told?.state, "confirmed", name);
      }
      s.object();
      await s.run("review");
      await look(s);
      assert.deepEqual(s.published(), ["success", "failure"], name);
    }
  });

  it("gives the pass again when the reviewer is satisfied at the same commit", async () => {
    const s = await passed({ checks: "pending" });
    const thread = s.object();
    await s.run("review");
    await look(s);
    await s.h.host.threads.setResolved?.(s.pr.ref, thread, true);
    await s.run("review");
    await look(s);
    assert.deepEqual(s.published(), ["success", "failure", "success"]);
  });

  it("looks a little later after a comment, once for a burst, and not for Hail's own", async () => {
    const s = await passed({ checks: "pending" });
    s.object();
    const target = { kind: "pr" as const, ...s.pr.ref };
    const say = async (author: Actor): Promise<void> => {
      const { id } = s.h.host.addComment(target, author, "I looked again.");
      await s.run("comment", { commentId: id });
    };
    const start = s.h.clock.now().getTime();
    await say(BOT);
    assert.deepEqual(await s.looks(), []);
    await say(HELPER);
    s.h.clock.advance(10_000);
    await say(HELPER);
    const due = (await s.looks()).map(({ availableAt }) => availableAt.getTime() - start);
    assert.deepEqual(due, [REVIEW_LOOK_MS]);
    await look(s);
    assert.deepEqual(s.published(), ["success", "failure"]);
  });

  it("makes one look of a flood by strangers, starts no agent, and looks once in two minutes", async () => {
    const s = await passed({ checks: "pending" });
    const target = { kind: "pr" as const, ...s.pr.ref };
    const stranger = { login: "mallory", id: "6666" };
    const waits = await s.h.waits.list(s.key);
    const flood = async (): Promise<void> => {
      for (let n = 0; n < 10; n += 1) {
        const { id } = s.h.host.addComment(target, stranger, "This asks for changes. Look again!");
        await s.run("comment", { commentId: id, authorId: stranger.id });
        await s.run("review", { authorId: stranger.id });
        s.h.clock.advance(1_000);
      }
    };
    const queued = async (): Promise<JobKind[]> =>
      (await s.h.store.list({ threadKey: s.key, states: ["queued"] })).map(({ kind }) => kind);
    await flood();
    assert.deepEqual(await queued(), [LOOK]);
    assert.deepEqual((await look(s)).queued, [], "the look plans nothing");
    const ended = s.h.clock.now().getTime();
    await flood();
    assert.deepEqual(await queued(), [LOOK]);
    const [next] = await s.looks();
    assert.equal((next?.availableAt.getTime() ?? 0) - ended >= REVIEW_LOOK_MS, true);
    assert.deepEqual(await s.h.waits.list(s.key), waits);
    assert.deepEqual(s.published(), ["success"]);
  });

  it("looks after a check, also when the loop has ended", async () => {
    const s = await passed();
    await s.h.store.supersedeQueued(s.key, "test");
    await s.h.waits.clear(s.key);
    s.object();
    const repo = "octo-org/widgets";
    const payload = { headSha: s.pr.headSha };
    const kind = "check_suite";
    await s.h.run({ kind, threadKey: repo, dedupeKey: `${repo}:${kind}`, payload });
    await look(s);
    assert.deepEqual(s.published(), ["success", "failure"]);
  });

  it("only corrects the check: it plans nothing, and publishes nothing that stands already", async () => {
    const s = await passed({ checks: "pending" });
    const waits = await s.h.waits.list(s.key);
    await s.run("review");
    const { job, queued } = await look(s);
    assert.equal(job.outcome?.reason, "review-check");
    assert.deepEqual(queued, []);
    assert.deepEqual(await s.h.waits.list(s.key), waits);
    assert.deepEqual(s.published(), ["success"]);
  });

  it("comes back when the reviews cannot be read", async () => {
    const s = await passed({ checks: "pending" });
    s.object();
    await s.run("review");
    s.h.host.fail("threads.list", "transient");
    assert.equal((await look(s)).result, "retry");
    assert.deepEqual(s.published(), ["success"]);
  });

  it("writes nothing once consent is gone", async () => {
    const s = await passed({ checks: "pending" });
    s.object();
    await s.run("review");
    await s.h.host.labels?.remove({ kind: "pr", ...s.pr.ref }, [...s.pr.labels]);
    await look(s);
    assert.deepEqual(s.published(), ["success"]);
  });

  it("costs nothing where no check is published or no external review counts", async () => {
    for (const options of [{}, { reviewCheck: NAME, external: "advisory" as const }]) {
      const s = await passed({ checks: "pending" }, options);
      s.object();
      await s.run("review");
      assert.deepEqual(await s.looks(), []);
    }
  });
});

describe("a passed check and a change of the base branch", () => {
  const retarget = (s: Scene, diff: string): void => {
    s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
    s.h.host.setFiles(s.pr.ref, [], { diff });
  };

  it("goes back to pending as soon as the change is seen, before any review ran", async () => {
    for (const kind of ["pr.edited", "run.external-review"] as const) {
      const s = await passed();
      assert.deepEqual(s.published(), ["success"], kind);
      retarget(s, "+something else");
      const { queued } = await s.run(kind);
      assert.deepEqual(s.published(), ["success", "pending"], kind);
      assert.ok(
        queued.some((next) => next.kind === "run.internal-review"),
        kind,
      );
    }
  });

  it("is taken back also when a person was told a stop", async () => {
    const s = await passed({ secrets: "blocked" });
    retarget(s, "+something else");
    await s.run("pr.edited");
    assert.deepEqual(s.published(), ["success", "pending"]);
  });

  it("stays when the pull request changes the very same on the other branch", async () => {
    const s = await passed();
    const diff = await s.h.host.prs.diff(s.pr.ref);
    retarget(s, diff);
    await s.run("pr.edited");
    assert.deepEqual(s.published(), ["success"]);
  });

  it("is tried again when the code host did not take it, and nothing is noted before", async () => {
    const s = await passed();
    retarget(s, "+something else");
    s.h.host.fail("checks.publishOwn", "transient");
    assert.equal((await s.run("pr.edited")).result, "retry");
    assert.deepEqual(
      (await s.h.effects.get(s.key, BASE_SEEN_EFFECT, s.pr.headSha))?.detail?.["branch"],
      "main",
    );
  });
});

describe("whether Hail publishes a check", () => {
  const once = async (mode: "shadow" | "live") => {
    const h = createStageHarness({ settings: { reviewCheck: NAME } });
    h.mode = mode;
    const pr = h.addOptedInPr();
    const { job } = await h.run(h.jobFor(LOOK, pr.ref, {}, "t1"));
    return {
      reason: job.outcome?.reason,
      published: h.host.callsTo("checks.publishOwn").length,
    };
  };

  it("does nothing in shadow, and in live looks for a check that was published", async () => {
    assert.deepEqual(await once("shadow"), { reason: "not-published", published: 0 });
    const live = await once("live");
    assert.notEqual(live.reason, "not-published");
    assert.equal(live.published, 0);
  });
});
