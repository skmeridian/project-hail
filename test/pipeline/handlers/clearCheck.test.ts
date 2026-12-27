import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JobKind } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { clearTitle } from "../../../src/pipeline/handlers/clearCheck.js";
import type { ClearReason } from "../../../src/pipeline/handlers/clearCheck.js";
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
    await s.gate();
    assert.deepEqual(s.published(), ["success clear", "pending hold", "success clear"]);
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
    // The gate asks for its rules after it has read the facts, the holds among them.
    const { gateConfig } = s.h;
    let written = false;
    Object.defineProperty(s.h, "gateConfig", {
      get: () => {
        if (!written) s.write("bot:hold");
        written = true;
        return gateConfig;
      },
    });
    await s.gate();
    assert.ok(written);
    assert.deepEqual(s.published(), []);
  });
});
