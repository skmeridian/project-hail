import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LeaseLostError, RunnersPausedError } from "../../../src/core/types.js";
import type { JobKind, JsonObject, Outcome } from "../../../src/core/types.js";
import type { Comment } from "../../../src/forge/types.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { registerHandlers } from "../../../src/pipeline/handlers/registry.js";
import {
  CONSENT_LOOK_MS,
  CONSENT_RETRY_MS,
  RUN_LOOK_MS,
  watchedStep,
} from "../../../src/pipeline/handlers/runWatch.js";
import type { RunCheck } from "../../../src/pipeline/handlers/runWatch.js";
import { MONA } from "./harness.js";
import { answer, world } from "./support.js";

type World = ReturnType<typeof world>;

const KIND = "run.internal-review";
const PASS = answer(({ headSha: head }) => ({
  ...{ verdict: "pass", head, summary: "Looks right.", findings: [] },
}));

const settled = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const later = async (w: World, ms: number): Promise<void> => {
  w.clock.advance(ms);
  await settled();
};

/** Scripts one run during which `during` happens. It ends when it is stopped, or by itself after that. */
function script(w: World, during: (signal: AbortSignal) => Promise<void>): { stopped: boolean } {
  const seen = { stopped: false };
  w.agents.script(async (runner, request) => {
    assert.ok(request.signal);
    await during(request.signal);
    seen.stopped = request.signal.aborted;
    if (seen.stopped) return { ok: false, failure: { class: "failed" }, finalMessage: "" };
    return PASS(runner, request);
  });
  return seen;
}

const review = (w: World): Promise<Outcome> => {
  const handler = registerHandlers(w.deps).get(KIND);
  assert.ok(handler);
  return Promise.resolve(handler(w.context(KIND)));
};
const event = (w: World, kind: JobKind, payload: JsonObject = {}, name = "") =>
  w.harness.store.enqueue(w.harness.jobFor(kind, w.pr, payload, name));
const reads = (w: World): number => w.host.callsTo("prs.get").length;

describe("a running agent", () => {
  it("is ended within seconds after the label was taken off, and nothing of its result counts", async () => {
    const w = world();
    const run = script(w, async () => {
      w.revokeConsent();
      await event(w, "pr.unlabeled");
      await later(w, RUN_LOOK_MS);
    });
    const outcome = await review(w);
    assert.equal(run.stopped, true);
    assert.deepEqual([outcome.kind, outcome.reason], ["ignored", "no-consent"]);
    assert.deepEqual([w.verdicts.rows, w.posted()], [[], []]);
    assert.equal(w.budget.settled.length, 1, "what it used is counted");
    assert.equal(w.checkouts.released, 1);
    const logged = w.log.events.filter(({ name }) => name === "run.stopped");
    assert.deepEqual(
      logged.map(({ fields }) => fields),
      [{ reason: "ConsentWithdrawnError" }],
    );
  });

  describe("under consent by command", () => {
    const byCommand = async () => {
      const w = world();
      const { harness } = w;
      assert.ok(harness.settings);
      harness.settings = {
        ...harness.settings,
        consent: { mode: "command", on: "bot:on", off: "bot:off" },
      };
      const target = { kind: "pr" as const, ...w.pr };
      const on = w.host.addComment(target, MONA, "bot:on");
      await harness.run(harness.jobFor("comment", w.pr, { commentId: on.id, authorId: "u-mona" }));
      const off = (): Comment => {
        w.clock.advance(1_000);
        return w.host.addComment(target, MONA, "bot:off");
      };
      return { w, off, lists: () => w.host.callsTo("comments.list").length };
    };

    it("is ended by an off, whose own job waits behind the run", async () => {
      const { w, off } = await byCommand();
      const run = script(w, async () => {
        const { id } = off();
        await event(w, "comment", { commentId: id, authorId: "u-mona" }, id);
        await later(w, RUN_LOOK_MS);
      });
      assert.equal((await review(w)).reason, "no-consent");
      assert.equal(run.stopped, true);
      assert.deepEqual(w.verdicts.rows, []);
    });

    it("is ended by an off whose first look failed, and a failing host is asked once a minute", async () => {
      const { w, off, lists } = await byCommand();
      const run = script(w, async (signal) => {
        const { id } = off();
        await event(w, "comment", { commentId: id, authorId: "u-mona" }, id);
        w.host.fail("comments.list", "transient", { times: 1 });
        const before = lists();
        await later(w, RUN_LOOK_MS);
        for (let ms = RUN_LOOK_MS; ms < CONSENT_RETRY_MS; ms += RUN_LOOK_MS) {
          await later(w, RUN_LOOK_MS);
        }
        assert.deepEqual([signal.aborted, lists() - before], [false, 1]);
        await later(w, RUN_LOOK_MS);
      });
      assert.equal((await review(w)).reason, "no-consent");
      assert.equal(run.stopped, true);
    });

    it("is ended by an off whose event got lost, at the look every five minutes", async () => {
      const { w, off } = await byCommand();
      const run = script(w, async (signal) => {
        off();
        for (let ms = RUN_LOOK_MS; ms < CONSENT_LOOK_MS; ms += RUN_LOOK_MS) {
          await later(w, RUN_LOOK_MS);
        }
        assert.equal(signal.aborted, false);
        await later(w, RUN_LOOK_MS);
      });
      assert.equal((await review(w)).reason, "no-consent");
      assert.equal(run.stopped, true);
    });

    it("keeps its result when a look without any event failed right before it ended", async () => {
      const { w } = await byCommand();
      const run = script(w, async () => {
        w.host.fail("comments.list", "transient", { times: 1 });
        for (let ms = 0; ms < CONSENT_LOOK_MS; ms += RUN_LOOK_MS) await later(w, RUN_LOOK_MS);
        assert.equal(w.log.events.filter(({ name }) => name === "run.look.warn").length, 1);
      });
      assert.equal((await review(w)).reason, "review-pass");
      assert.equal(run.stopped, false);
    });
  });

  it("goes on after an event that changes nothing, which costs one look at the code host", async () => {
    const w = world();
    const run = script(w, async () => {
      await event(w, "comment", { commentId: "1" }, "1");
      const before = reads(w);
      for (let i = 0; i < 6; i += 1) await later(w, RUN_LOOK_MS);
      assert.equal(reads(w) - before, 1);
      await event(w, "comment", { commentId: "1", editVersion: "2" }, "1");
      await later(w, RUN_LOOK_MS);
      assert.equal(reads(w) - before, 2, "a later event of the same comment is looked at too");
    });
    assert.equal((await review(w)).reason, "review-pass");
    assert.equal(run.stopped, false);
  });

  it("is ended a few minutes later when the event got lost", async () => {
    const w = world();
    const run = script(w, async (signal) => {
      w.revokeConsent();
      for (let ms = 0; ms < CONSENT_LOOK_MS - RUN_LOOK_MS; ms += RUN_LOOK_MS) {
        await later(w, RUN_LOOK_MS);
      }
      assert.equal(signal.aborted, false);
      await later(w, RUN_LOOK_MS);
    });
    assert.equal((await review(w)).reason, "no-consent");
    assert.equal(run.stopped, true);
  });

  it("goes on while consent cannot be read, and is asked again a minute later", async () => {
    const w = world();
    const run = script(w, async (signal) => {
      w.host.fail("prs.get", "transient", { times: 1 });
      await event(w, "pr.unlabeled");
      await later(w, RUN_LOOK_MS);
      w.revokeConsent();
      await later(w, CONSENT_RETRY_MS - RUN_LOOK_MS);
      assert.equal(signal.aborted, false);
      await later(w, RUN_LOOK_MS);
    });
    assert.equal((await review(w)).reason, "no-consent");
    assert.equal(run.stopped, true);
  });
});

describe("watchedStep", () => {
  const watched = (w: World, ...checks: RunCheck[]) =>
    watchedStep(
      createReviewHandler,
      checks.map((check) => () => check),
    )(w.deps)(w.context(KIND));

  it("ends the step with the error of the check, so its class decides about the job", async () => {
    const w = world();
    script(w, () => later(w, RUN_LOOK_MS));
    const paused = new RunnersPausedError("the mode changed", new Date(0));
    const none = (): Promise<null> => Promise.resolve(null);
    await assert.rejects(
      watched(w, none, () => Promise.resolve(paused)),
      (error) => error === paused,
    );
    assert.deepEqual([w.verdicts.rows, w.checkouts.released], [[], 1]);
  });

  it("asks again after a check that failed, and asks the others meanwhile", async () => {
    const w = world();
    let asked = 0;
    const run = script(w, async () => {
      await later(w, RUN_LOOK_MS);
      await later(w, RUN_LOOK_MS);
    });
    const outcome = await watched(
      w,
      () => Promise.reject(new Error("no answer")),
      () => Promise.resolve(((asked += 1), null)),
    );
    assert.deepEqual([outcome.reason, run.stopped, asked], ["review-pass", false, 2]);
  });

  it("leaves a lost lease what it is, and asks nothing once the step ended", async () => {
    const w = world();
    let asked = 0;
    const lost = watchedStep(
      () => async () => {
        await later(w, RUN_LOOK_MS);
        throw new LeaseLostError();
      },
      [() => () => Promise.resolve(((asked += 1), new Error("stop")))],
    )(w.deps);
    await assert.rejects(Promise.resolve(lost(w.context(KIND))), LeaseLostError);
    await later(w, 10 * RUN_LOOK_MS);
    assert.equal(asked, 1);
  });
});
