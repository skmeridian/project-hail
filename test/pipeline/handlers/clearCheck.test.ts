import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JobKind } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { clearTitle } from "../../../src/pipeline/handlers/clearCheck.js";
import type { ClearReason } from "../../../src/pipeline/handlers/clearCheck.js";
import { settleQueueFailure } from "../../../src/pipeline/handlers/queueElsewhere.js";
import { showPassNow } from "../../../src/pipeline/handlers/reviewCheck.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const REVIEW = "hail/review";
const CLEAR = "hail/clear";
const MONA = { login: "mona", id: "u-mona" };

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  verdict(verdict: "pass" | "changes"): Promise<void>;
  gate(): Promise<RunReport>;
  /** Mona writes a comment, and its job runs. */
  hear(body: string): Promise<RunReport>;
  /** Something happened at the pull request, and its job runs. */
  event(kind: JobKind): Promise<RunReport>;
  /** Mona writes a comment that no job has handled yet. */
  write(body: string): string;
  /** Runs every queued look at Hail's own checks. The number of them. */
  look(): Promise<number>;
  /** What Hail published under the name of the check, as `state reason`, in order. */
  published(): string[];
}

function scene(settings: Record<string, unknown> = { reviewCheck: REVIEW, clearCheck: CLEAR }) {
  const h = createStageHarness({ stages: { internal: "required", external: "off" }, settings });
  h.gateConfig = { ...h.gateConfig, internalReview: "required", allowUnreviewed: false };
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  let count = 0;
  const run = (kind: JobKind, payload = {}): Promise<RunReport> => {
    count += 1;
    h.clock.advance(15_000);
    return h.run(h.jobFor(kind, pr.ref, payload, `t${String(count)}`));
  };
  const write = (body: string): string =>
    h.host.addComment({ kind: "pr", ...pr.ref }, MONA, body).id;
  const s: Scene = {
    ...{ h, pr, key, write },
    event: (kind) => run(kind),
    verdict: (verdict) =>
      h.verdicts.record({
        ...{ threadKey: key, headSha: pr.headSha, source: "internal", verdict },
        ...{ cycle: (count += 1), detail: ON_MAIN },
      }),
    gate: async () => {
      await h.store.supersedeQueued(key, "test", ["run.merge"]);
      return run("run.merge", { headSha: pr.headSha });
    },
    hear: (body) => {
      h.clock.advance(1000);
      return run("comment", { commentId: write(body), authorId: MONA.id });
    },
    look: async () => {
      const queued: Job[] = await h.store.list({ threadKey: key, states: ["queued"] });
      const looks = queued.filter(({ kind }) => kind === "run.review-check");
      await h.store.supersedeQueued(key, "test", ["run.review-check"]);
      for (const { payload } of looks) await run("run.review-check", { ...payload });
      return looks.length;
    },
    published: () =>
      h.host
        .callsTo("checks.publishOwn")
        .map(({ args }) => args[1] as { name: string; state: string; sha: string; summary: string })
        .filter(({ name }) => name === CLEAR)
        .map(({ state, sha, summary }) => {
          assert.equal(sha, pr.headSha);
          const reason = summary.split(":")[0] as ClearReason;
          assert.equal(summary, clearTitle(reason));
          return `${state} ${reason}`;
        }),
  };
  return s;
}

/** A pull request whose check says that nothing holds it back. */
async function cleared(): Promise<Scene> {
  const s = scene();
  await s.verdict("pass");
  await s.gate();
  assert.deepEqual(s.published(), ["success clear"]);
  return s;
}

const unlabel = ({ h, pr }: Scene) =>
  h.host.labels?.remove({ kind: "pr", ...pr.ref }, [...pr.labels]);

describe("the check that nothing holds the pull request back", () => {
  it("is published only when the repository names it", async () => {
    const s = scene({ reviewCheck: REVIEW });
    await s.verdict("pass");
    await s.gate();
    await s.hear("bot:hold");
    await s.look();
    assert.deepEqual(s.published(), []);
  });

  it("lets another program merge a finished pull request whose budget is used up", async () => {
    const told = async (s: Scene) => {
      const jobs = await s.h.store.list({ threadKey: s.key, kinds: ["run.notice"] });
      return jobs.map(({ payload }) => payload["reason"]);
    };
    const s = scene();
    s.h.mergeConfig = { ...s.h.mergeConfig, mode: "manual" };
    s.h.world.budgetStopped = true;
    s.h.world.secrets = "pending";
    await s.verdict("pass");
    // A scan ends by itself, and the gate still asks for it.
    assert.equal((await s.gate()).job.outcome?.reason, "secrets-clean-pending");
    assert.deepEqual(await told(s), []);
    s.h.world.secrets = "clean";
    assert.equal((await s.gate()).job.outcome?.reason, "budget-exhausted");
    assert.deepEqual(s.published(), ["success clear"]);
    assert.deepEqual(await told(s), []);

    // Now something is left to do, and nothing to pay for it with.
    s.h.host.addThread(s.pr.ref, { author: MONA });
    await s.gate();
    assert.deepEqual(await told(s), ["threads-unresolved"]);
    await s.gate();
    assert.deepEqual(await told(s), ["threads-unresolved"]);

    // Where Hail merges itself, the budget stops the merge, so people are told.
    const own = scene();
    own.h.world.budgetStopped = true;
    await own.verdict("pass");
    await own.gate();
    assert.deepEqual(await told(own), ["budget-exhausted"]);
  });

  it("follows the reviews of exactly this commit, and is written once for each answer", async () => {
    const s = scene();
    await s.gate();
    await s.gate();
    assert.deepEqual(s.published(), ["pending not-reviewed"]);
    await s.verdict("pass");
    await s.gate();
    await s.gate();
    assert.deepEqual(s.published(), ["pending not-reviewed", "success clear"]);
    await s.verdict("changes");
    await s.gate();
    assert.deepEqual(s.published().at(-1), "pending not-reviewed");
  });

  it("may be the first answer at a commit when a passed review asks for the look", async () => {
    const s = scene();
    await s.verdict("pass");
    await s.event("run.review-check");
    assert.deepEqual(s.published(), [], "any other look only corrects");
    for (const job of showPassNow({ reviewCheck: REVIEW }, s.key)) await s.h.store.enqueue(job);
    assert.equal(await s.look(), 1);
    assert.deepEqual(s.published(), ["success clear"]);
  });

  it("says that the commit is new when an earlier one was reviewed", async () => {
    const s = scene();
    await s.h.verdicts.record({
      ...{ threadKey: s.key, headSha: "e".repeat(40), source: "internal", verdict: "pass" },
      ...{ cycle: 1, detail: ON_MAIN },
    });
    await s.gate();
    assert.deepEqual(s.published(), ["pending new-head"]);
  });

  it("goes back for a hold by the look the command asks for, and returns when it is lifted", async () => {
    const s = await cleared();
    await s.hear("bot:hold");
    assert.equal(await s.look(), 1);
    assert.deepEqual(s.published(), ["success clear", "pending hold"]);
    await s.hear("bot:unhold");
    assert.equal(await s.look(), 1, "by a look of its own: the gate may be far away");
    assert.deepEqual(s.published(), ["success clear", "pending hold", "success clear"]);
  });

  it("returns by a look of its own when `on` answers an `off`", async () => {
    const s = await cleared();
    await s.hear("bot:off");
    await s.look();
    await s.hear("bot:on");
    assert.equal(await s.look(), 1);
    assert.deepEqual(s.published(), ["success clear", "pending off", "success clear"]);
  });

  it("goes back for a hold in a comment that no job handled yet", async () => {
    const s = await cleared();
    s.write("bot:hold");
    await s.gate();
    assert.deepEqual(s.published().at(-1), "pending hold");
  });

  it("goes back after an `off`, although the opt-in is gone then", async () => {
    for (const labelled of [true, false]) {
      const s = await cleared();
      if (!labelled) await unlabel(s);
      await s.hear("bot:off");
      assert.equal(await s.look(), 1);
      assert.deepEqual(s.published(), ["success clear", "pending off"], String(labelled));
      await s.gate();
      assert.equal(s.published().length, 2, "once");
    }
  });

  it("goes back for a hold after the label is gone, and gives no success without it", async () => {
    const s = await cleared();
    await unlabel(s);
    await s.event("pr.unlabeled");
    await s.look();
    assert.deepEqual(s.published(), ["success clear"], "a removed label takes nothing back");
    await s.hear("bot:hold");
    assert.equal(await s.look(), 1);
    assert.deepEqual(s.published(), ["success clear", "pending hold"]);
    await s.hear("bot:unhold");
    await s.gate();
    await s.look();
    assert.deepEqual(s.published(), ["success clear", "pending hold"]);
  });

  it("goes back for a hold written into the description, with and without the label", async () => {
    for (const labelled of [true, false]) {
      const s = await cleared();
      if (!labelled) await unlabel(s);
      s.h.host.editPr(s.pr.ref, { body: "bot:hold-merge" });
      await s.event("pr.edited");
      assert.equal(await s.look(), 1);
      assert.deepEqual(s.published(), ["success clear", "pending hold"], String(labelled));
    }
  });

  it("goes back for the operator's stop and for what cannot be read", async () => {
    const stopped = await cleared();
    stopped.h.world.killSwitch = true;
    await stopped.gate();
    assert.deepEqual(stopped.published().at(-1), "pending stopped");

    const lost = await cleared();
    const job = lost.h.jobFor("run.merge", lost.pr.ref, { headSha: lost.pr.headSha }, "lost");
    await lost.h.store.supersedeQueued(lost.key, "test");
    lost.h.host.fail("comments.list", "transient", { times: 99 });
    for (const tries of [1, 2]) {
      const report = await lost.h.run(job);
      assert.equal(report.job.attempts, tries);
      lost.h.clock.advance(report.job.availableAt.getTime() - lost.h.clock.now().getTime());
      assert.equal(lost.published().length, tries, "a first failure alone takes nothing back");
    }
    assert.deepEqual(lost.published().at(-1), "pending unreadable");
  });

  it("goes back at once at a rate limit, and never becomes a success on a failed read", async () => {
    const limited = await cleared();
    limited.h.host.fail("comments.list", "rate_limited", { times: 99 });
    await limited.gate();
    assert.deepEqual(limited.published().at(-1), "pending unreadable");

    const s = scene();
    await s.gate();
    await s.verdict("pass");
    s.h.host.fail("comments.list", "transient", { times: 99 });
    const job = s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha }, "lost");
    await s.h.store.supersedeQueued(s.key, "test");
    for (let tries = 0; tries < 3; tries += 1) {
      const { job: ran } = await s.h.run(job);
      s.h.clock.advance(ran.availableAt.getTime() - s.h.clock.now().getTime());
    }
    assert.ok(!s.published().some((said) => said.startsWith("success")));
  });

  /** Runs `change` once, after the gate has read the facts and before it reads them again. */
  function between(s: Scene, change: () => unknown): void {
    const { gateConfig } = s.h;
    let done = false;
    Object.defineProperty(s.h, "gateConfig", {
      get: () => {
        if (!done) change();
        done = true;
        return gateConfig;
      },
    });
  }

  it("goes back for a hold it has read, also when the second read fails or finds an `off`", async () => {
    for (const error of ["transient", "rate_limited"] as const) {
      const s = await cleared();
      s.write("bot:hold");
      between(s, () => s.h.host.fail("comments.list", error, { times: 1 }));
      await s.gate();
      assert.deepEqual(s.published(), ["success clear", "pending hold"], error);
    }
    const s = await cleared();
    s.write("bot:hold");
    between(s, () => s.write("bot:off"));
    await s.gate();
    assert.match(s.published().at(-1) ?? "", /^pending/u);
  });

  it("stays when the second read finds the hold lifted, and is tried again when a success could not be confirmed", async () => {
    const lifted = await cleared();
    await lifted.h.holds.place(lifted.key, "comment:1", "held", MONA, lifted.h.clock.now());
    between(lifted, () => lifted.h.holds.lift(lifted.key, "comment:1", MONA));
    await lifted.gate();
    assert.deepEqual(lifted.published(), ["success clear"]);

    const s = scene();
    await s.verdict("pass");
    between(s, () => s.h.host.fail("comments.list", "transient", { times: 1 }));
    assert.equal((await s.gate()).job.state, "queued", "tried again");
  });

  it("says the same again after another answer came in between, also within one job", async () => {
    const s = await cleared();
    const job = s.h.jobFor("run.review-check", s.pr.ref, {}, "again");
    const run = async (): Promise<void> => {
      s.h.host.fail("comments.list", "rate_limited");
      const { job: ran } = await s.h.run(job);
      s.h.host.clearFailures();
      s.h.clock.advance(Math.max(0, ran.availableAt.getTime() - s.h.clock.now().getTime()));
    };
    await run();
    assert.deepEqual(s.published(), ["success clear", "pending unreadable"]);
    const [waiting] = await s.h.store.list({ threadKey: s.key, states: ["queued"] });
    assert.equal(waiting?.kind, "run.review-check", "it comes back by itself");
    await s.gate();
    await run();
    await s.gate();
    const twice = ["pending unreadable", "success clear"];
    assert.deepEqual(s.published(), ["success clear", ...twice, ...twice]);
  });

  it("looks at once for a new hold while an earlier look waits to be tried again", async () => {
    const s = await cleared();
    await s.hear("bot:hold");
    const [first] = await s.h.store.list({ threadKey: s.key, states: ["queued"] });
    assert.ok(first?.kind === "run.review-check");
    const { kind, threadKey, dedupeKey, payload } = first;
    s.h.host.fail("prs.get", "transient", { times: 1 });
    assert.equal((await s.h.run({ kind, threadKey, dedupeKey, payload })).job.state, "queued");
    await s.hear("bot:hold");
    const looks = (await s.h.store.list({ threadKey: s.key, states: ["queued"] })).filter(
      (job) => job.kind === "run.review-check",
    );
    assert.equal(looks.length, 2);
    assert.ok(looks.some(({ availableAt }) => availableAt.getTime() <= s.h.clock.now().getTime()));
  });

  it("looks at once when the branch is pushed back to a commit that was cleared", async () => {
    const s = await cleared();
    s.h.host.pushHead(s.pr.ref);
    await s.event("pr.synchronize");
    await s.look();
    await s.hear("bot:hold");
    await s.look();
    s.h.host.pushHead(s.pr.ref, s.pr.headSha);
    await s.event("pr.synchronize");
    await s.look();
    const [run] = (await s.h.host.checks.atCommit(s.pr.ref.repo, s.pr.headSha)).filter(
      ({ name }) => name === CLEAR,
    );
    assert.equal(run?.title, clearTitle("hold"));
  });

  it("writes nothing in shadow mode, and nothing at first without consent", async () => {
    const shadow = scene();
    shadow.h.mode = "shadow";
    await shadow.verdict("pass");
    await shadow.gate();
    assert.deepEqual(shadow.published(), []);

    const without = scene();
    await without.verdict("pass");
    await unlabel(without);
    await without.hear("bot:hold");
    await without.look();
    await without.gate();
    assert.deepEqual(without.published(), [], "there was no success to take back");
  });

  it("publishes nothing when a hold arrives right before the write", async () => {
    const s = scene();
    await s.verdict("pass");
    let written = false;
    between(s, () => {
      s.write("bot:hold");
      written = true;
    });
    await s.gate();
    assert.ok(written);
    assert.deepEqual(s.published(), []);
  });

  it("is pending while a fixer is queued or at work for the commit, whatever started it", async () => {
    const s = await cleared();
    const look = (): Promise<RunReport> => s.event("run.review-check");
    await s.h.store.supersedeQueued(s.key, "test");
    await s.h.store.enqueue(s.h.jobFor("run.fixer", s.pr.ref, { headSha: "c".repeat(40) }, "old"));
    await look();
    assert.deepEqual(s.published(), ["success clear"], "a fixer of another commit does not count");
    await s.h.store.enqueue(s.h.jobFor("run.fixer", s.pr.ref, { headSha: s.pr.headSha }, "now"));
    await look();
    await look();
    assert.deepEqual(s.published(), ["success clear", "pending fixing"]);
    await s.h.store.supersedeQueued(s.key, "test", ["run.fixer"]);
    await look();
    assert.deepEqual(s.published(), ["success clear", "pending fixing", "success clear"]);
  });

  it("stays pending while a failed merge test is being fixed", async () => {
    const s = await cleared();
    const head = s.pr.headSha;
    const row = {
      batchSha: "b".repeat(40),
      removalAt: "2026-12-27T00:00:00.000Z",
      told: false,
      checks: [{ name: "heavy" }],
    };
    const open = async (told: boolean): Promise<void> => {
      await s.h.effects.reserve(s.key, "queue-failure-elsewhere", head, head);
      await s.h.effects.confirm(s.key, "queue-failure-elsewhere", head, { ...row, told });
    };
    const republish = async (): Promise<void> => {
      const at = String(s.h.clock.now().getTime());
      await s.h.store.enqueue(s.h.jobFor("run.review-check", s.pr.ref, {}, `fixing-${at}`));
      assert.equal(await s.look(), 1);
    };
    await open(false);
    await republish();
    assert.equal(s.published().at(-1), "pending fixing");
    await open(true);
    await republish();
    assert.equal(s.published().at(-1), "pending merge-test", "a person was told");
    await settleQueueFailure(s.h.deps, s.key, head);
    await republish();
    assert.equal(s.published().at(-1), "success clear");
    const labels = [...s.h.host.peekPr(s.pr.ref).labels];
    s.h.host.editPr(s.pr.ref, { labels: [] }, MONA);
    await open(true);
    await republish();
    assert.equal(s.published().at(-1), "pending merge-test", "also when the opt-in is gone");
    s.h.host.editPr(s.pr.ref, { labels }, MONA);
    await settleQueueFailure(s.h.deps, s.key, head);
    await republish();
    assert.equal(s.published().at(-1), "success clear", "a trusted retry settled it");
    await open(false);
    await settleQueueFailure(s.h.deps, s.key, head);
    await republish();
    assert.equal(s.published().at(-1), "pending fixing", "the fixer still has it");

    await open(false);
    const before = s.h.host.callsTo("checks.publishOwn").length;
    s.h.host.pushHead(s.pr.ref);
    const next = s.h.host.peekPr(s.pr.ref).headSha;
    await s.h.store.supersedeQueued(s.key, "test", ["run.merge"]);
    await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: next }, "new-head"));
    const published = s.h.host
      .callsTo("checks.publishOwn")
      .slice(before)
      .map(({ args }) => args[1] as { name: string; sha: string; summary: string })
      .filter(({ name, sha }) => name === CLEAR && sha === next);
    assert.ok(published.length > 0);
    assert.ok(published.every(({ summary }) => !summary.startsWith(clearTitle("fixing"))));
  });
});
