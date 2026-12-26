import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LeaseLostError, RunnersPausedError } from "../../../src/core/types.js";
import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import type { JobKind, JsonObject, Outcome } from "../../../src/core/types.js";
import { HostError } from "../../../src/forge/types.js";
import type { Actor, Comment, ConsentPolicy, PrRef } from "../../../src/forge/types.js";
import type { OptInByRole } from "../../../src/pipeline/consent/index.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { registerHandlers } from "../../../src/pipeline/handlers/registry.js";
import {
  CONSENT_LOOK_MS,
  CONSENT_RETRY_MS,
  RUN_LOOK_MS,
  watchRuns,
} from "../../../src/pipeline/handlers/runWatch.js";
import type { RunCheck, RunStop } from "../../../src/pipeline/handlers/runWatch.js";
import type { Finding } from "../../../src/pipeline/types.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { BOB, BOT, MONA } from "./harness.js";
import { THREAD, answer, world } from "./support.js";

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
      [{ reason: "consent-withdrawn", consent: "not-opted-in" }],
    );
  });

  for (const why of ["consent-withdrawn", "mode-changed"]) {
    it(`keeps its checkout when ${why} ended it and one of its processes lives on`, async () => {
      const w = world();
      let holds = true;
      w.agents.script(async () => {
        if (why === "mode-changed") holds = false;
        else w.revokeConsent();
        await event(w, "pr.unlabeled");
        await later(w, RUN_LOOK_MS);
        await later(w, RUN_LOOK_MS);
        return { ok: false, failure: { class: "failed" }, finalMessage: "", processLeft: true };
      });
      const deps = { ...w.deps, modeHolds: () => Promise.resolve(holds) };
      const handler = registerHandlers(deps).get(KIND);
      assert.ok(handler);
      await Promise.resolve(handler(w.context(KIND))).catch((error: unknown) => {
        assert.ok(error instanceof RunnersPausedError);
      });
      const stop = w.log.events.find(({ name }) => name === "run.stopped");
      assert.equal(stop?.fields?.["reason"], why);
      assert.deepEqual(w.checkouts.left, [true], "nobody gets this checkout next");
    });
  }

  describe("under the consent label", () => {
    const say = (w: World, body: string, author = MONA): Comment => {
      w.clock.advance(1_000);
      return w.host.addComment({ kind: "pr", ...w.pr }, author, body);
    };

    it("is ended by an off at the first look, which puts the stop on record", async () => {
      const w = world();
      let id = "";
      const run = script(w, async () => {
        ({ id } = say(w, "bot:off"));
        await event(w, "comment", { commentId: id, authorId: "u-mona" }, id);
        await later(w, RUN_LOOK_MS);
      });
      const outcome: OutcomeWithFollowUps = await review(w);
      assert.equal(run.stopped, true);
      assert.deepEqual([outcome.kind, outcome.reason], ["ignored", "no-consent"]);
      assert.deepEqual(w.verdicts.rows, []);
      const stops = await w.harness.holds.active(w.harness.threadKey(w.pr));
      assert.deepEqual(
        stops.map((stop) => stop.id),
        [`stop:${id}`],
      );
    });

    it("is ended by an off whose event got lost, at the look every five minutes", async () => {
      const w = world();
      const run = script(w, async (signal) => {
        say(w, "bot:off");
        for (let ms = 2 * RUN_LOOK_MS; ms < CONSENT_LOOK_MS; ms += RUN_LOOK_MS) {
          await later(w, RUN_LOOK_MS);
        }
        assert.equal(signal.aborted, false);
        await later(w, RUN_LOOK_MS);
        await later(w, RUN_LOOK_MS);
      });
      assert.equal((await review(w)).reason, "no-consent");
      assert.equal(run.stopped, true);
    });

    it("goes on after an off of somebody who may not stop Hail", async () => {
      const w = world();
      const run = script(w, async () => {
        const { id } = say(w, "bot:off", BOB);
        await event(w, "comment", { commentId: id, authorId: "u-bob" }, id);
        await later(w, RUN_LOOK_MS);
        await later(w, RUN_LOOK_MS);
      });
      assert.equal((await review(w)).reason, "review-pass");
      assert.equal(run.stopped, false);
    });

    /** The role comes from the permission on the code host. */
    const roleOnHost = (w: World): void => {
      const { settings } = w.harness;
      assert.ok(settings);
      const { authz } = settings;
      const forgePermission = {
        ...({ admin: "maintainer", maintain: "maintainer", write: "none" } as const),
        ...({ triage: "none", read: "none", none: "none" } as const),
      };
      w.harness.settings = {
        ...settings,
        authz: { ...authz, sources: { ...authz.sources, forgePermission } },
      };
    };

    it("is ended at once by an off of somebody whose role comes from the code host", async () => {
      const w = world();
      roleOnHost(w);
      w.harness.permissions.setPermission("u-bob", "maintain");
      const run = script(w, async () => {
        const { id } = say(w, "bot:off", BOB);
        await event(w, "comment", { commentId: id, authorId: "u-bob" }, id);
        await later(w, RUN_LOOK_MS);
      });
      assert.equal((await review(w)).reason, "no-consent");
      assert.equal(run.stopped, true);
    });

    it("steps back behind the comment when the role of its author cannot be read", async () => {
      const w = world();
      roleOnHost(w);
      const run = script(w, async () => {
        w.harness.permissions.failTransiently();
        const { id } = say(w, "bot:off", BOB);
        await event(w, "comment", { commentId: id, authorId: "u-bob" }, id);
        await later(w, RUN_LOOK_MS);
        await later(w, RUN_LOOK_MS);
      });
      await assert.rejects(review(w), RunnersPausedError);
      assert.equal(run.stopped, true);
    });
  });

  describe("by an off that is gone before its own job ran", () => {
    const MODES: Readonly<Record<string, ConsentPolicy>> = {
      label: { mode: "label", label: "bot" },
      reviewer: { mode: "reviewer" },
      branch: { mode: "branch", pattern: "**" },
      command: { mode: "command", on: "bot:on", off: "bot:off" },
    };
    const opted = async (consent: ConsentPolicy): Promise<World> => {
      const w = world();
      const { harness } = w;
      assert.ok(harness.settings);
      harness.settings = { ...harness.settings, consent };
      const target = { kind: "pr" as const, ...w.pr };
      if (consent.mode === "reviewer") {
        w.host.editPr(w.pr, { requestedReviewers: [BOT] }, MONA);
      }
      if (consent.mode === "command") {
        const { id } = w.host.addComment(target, MONA, "bot:on");
        await harness.run(harness.jobFor("comment", w.pr, { commentId: id }, id));
      } else await harness.run(harness.jobFor("pr.labeled", w.pr));
      await harness.store.supersedeQueued(harness.threadKey(w.pr), "test");
      assert.equal((await harness.deps.readConsent(w.pr)).granted, true, consent.mode);
      return w;
    };
    const GONE: Readonly<Record<string, (w: World, id: string) => unknown>> = {
      deleted: (w, id) => w.host.deleteComment({ kind: "pr", ...w.pr }, id),
      "edited to something else": (w, id) =>
        w.host.editComment({ kind: "pr", ...w.pr }, id, { body: "Never mind." }),
    };

    for (const [mode, consent] of Object.entries(MODES)) {
      for (const [how, gone] of Object.entries(GONE)) {
        it(`${mode}, ${how}: the stop stands and is answered once, as if its job had been faster`, async () => {
          const w = await opted(consent);
          const { harness } = w;
          let id = "";
          const run = script(w, async (signal) => {
            w.clock.advance(1_000);
            ({ id } = w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off"));
            await event(w, "comment", { commentId: id, authorId: "u-mona" }, id);
            await later(w, RUN_LOOK_MS);
            assert.equal(signal.aborted, true);
            await gone(w, id);
          });
          const outcome: OutcomeWithFollowUps = await review(w);
          assert.equal(run.stopped, true);
          assert.equal(outcome.reason, "no-consent");
          const { queued } = await harness.run(
            harness.jobFor("comment", w.pr, { commentId: id }, id),
          );
          if (mode === "command" && how !== "deleted") {
            // There, a trusted person who takes the word out ends the `off`, and its job starts again.
            assert.equal((await harness.deps.readConsent(w.pr)).granted, true);
            assert.ok(queued.some((job) => job.kind === KIND));
            return;
          }
          const { granted, reason } = await harness.deps.readConsent(w.pr);
          assert.deepEqual([granted, reason], [false, "opted-out"]);
          assert.equal(await harness.optIns.get(harness.threadKey(w.pr)), null);
          const [answer, ...more] = w.posted();
          assert.match(answer ?? "", /^Hail is off on this pull request, stopped by `mona`/u);
          assert.deepEqual(more, []);
        });
      }
    }

    for (const [mode, consent] of Object.entries(MODES)) {
      for (const [how, gone] of Object.entries(GONE)) {
        // There, taking the word out of the comment ends the `off` itself.
        if (mode === "command" && how !== "deleted") continue;
        it(`${mode}, ${how} after the end failed: the record is enough to go on`, async () => {
          const w = await opted(consent);
          const { harness } = w;
          const key = harness.threadKey(w.pr);
          const { readConsent } = harness.deps;
          let [id, away] = ["", false];
          Object.assign(harness.deps, {
            readConsent: (pr: PrRef) =>
              away ? Promise.reject(new Error("the code host is away")) : readConsent(pr),
          });
          script(w, async () => {
            w.clock.advance(1_000);
            ({ id } = w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off"));
            await event(w, "comment", { commentId: id, authorId: "u-mona" }, id);
            await later(w, RUN_LOOK_MS);
            away = true;
          });
          const outcome: OutcomeWithFollowUps = await review(w);
          away = false;
          assert.deepEqual(
            outcome.followUps?.map(({ payload }) => payload["commentId"]),
            [id],
          );
          assert.deepEqual(w.posted(), []);
          assert.notEqual(await harness.optIns.get(key), null, "not stood down yet");

          await gone(w, id);
          const again = () => harness.run(harness.jobFor("comment", w.pr, { commentId: id }, id));
          await again();
          assert.equal(await harness.optIns.get(key), null);
          await harness.store.supersedeQueued(key, "test");
          await again();
          const [answer, ...more] = w.posted();
          assert.match(answer ?? "", /^Hail is off on this pull request, stopped by `mona`/u);
          assert.deepEqual(more, []);
        });
      }
    }

    it("goes again when a newer on stands by the time the run has ended", async () => {
      const w = await opted({ mode: "label", label: "bot" });
      const { harness } = w;
      const run = script(w, async () => {
        w.clock.advance(1_000);
        w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
        await event(w, "comment", {}, "lost");
        await later(w, RUN_LOOK_MS);
        for (const { id } of await harness.holds.active(harness.threadKey(w.pr))) {
          await harness.holds.lift(harness.threadKey(w.pr), id, { id: "u-mona", login: "mona" });
        }
      });
      await assert.rejects(review(w), RunnersPausedError);
      assert.equal(run.stopped, true);
      assert.deepEqual(w.posted(), []);
    });
  });

  describe("under consent by command", () => {
    const byCommand = async (who: Actor = MONA, optInByRole?: OptInByRole) => {
      const w = world();
      const { harness } = w;
      assert.ok(harness.settings);
      harness.settings = {
        ...harness.settings,
        consent: { mode: "command", on: "bot:on", off: "bot:off" },
        ...(optInByRole === undefined ? {} : { optInByRole }),
      };
      const target = { kind: "pr" as const, ...w.pr };
      const on = w.host.addComment(target, who, "bot:on");
      await harness.run(
        harness.jobFor("comment", w.pr, { commentId: on.id, authorId: who.id ?? "" }),
      );
      const off = (): Comment => {
        w.clock.advance(1_000);
        return w.host.addComment(target, who, "bot:off");
      };
      return { w, target, on, off, lists: () => w.host.callsTo("comments.list").length };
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

    it("goes on when the on was edited out and stands again at the next look", async () => {
      const { w, on, target } = await byCommand();
      const run = script(w, async () => {
        w.clock.advance(1_000);
        w.host.editComment(target, on.id, { body: "one moment", editor: MONA });
        await event(w, "comment", { commentId: on.id, authorId: "u-mona" }, on.id);
        await later(w, RUN_LOOK_MS);
        w.host.editComment(target, on.id, { body: "bot:on", editor: MONA });
        for (let i = 0; i < 3; i += 1) await later(w, RUN_LOOK_MS);
      });
      assert.notEqual((await review(w)).reason, "no-consent");
      assert.equal(run.stopped, false);
      assert.equal((await w.deps.readConsent(w.pr)).granted, true);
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

    describe("when the role on the code host lets an account opt in", () => {
      const ZED = { login: "zed", id: "u-zed" } as const;
      const byRole: OptInByRole = (_repo, { id }) => Promise.resolve(id === ZED.id);

      it("goes on after an event, and is ended by the off of that account", async () => {
        const { w, off } = await byCommand(ZED, byRole);
        const run = script(w, async (signal) => {
          await event(w, "comment", { commentId: "1" }, "1");
          for (let i = 0; i < 3; i += 1) await later(w, RUN_LOOK_MS);
          assert.equal(signal.aborted, false);
          const { id } = off();
          await event(w, "comment", { commentId: id, authorId: ZED.id }, id);
          await later(w, RUN_LOOK_MS);
        });
        assert.equal((await review(w)).reason, "no-consent");
        assert.equal(run.stopped, true);
      });

      it("goes on while the role cannot be read, and leaves the consent on record", async () => {
        let fails = false;
        const { w } = await byCommand(ZED, (repo, actor) =>
          fails ? Promise.reject(new HostError("transient", "bad gateway")) : byRole(repo, actor),
        );
        const run = script(w, async () => {
          fails = true;
          await event(w, "comment", { commentId: "1" }, "1");
          for (let i = 0; i < 3; i += 1) await later(w, RUN_LOOK_MS);
          fails = false;
        });
        assert.equal((await review(w)).reason, "review-pass");
        assert.equal(run.stopped, false);
      });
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

  it("goes on when the label is back at the next look", async () => {
    const w = world();
    const { labels } = await w.host.prs.get(w.pr);
    const run = script(w, async () => {
      w.revokeConsent();
      await event(w, "pr.unlabeled");
      await later(w, RUN_LOOK_MS);
      w.host.editPr(w.pr, { labels }, MONA);
      for (let i = 0; i < 6; i += 1) await later(w, RUN_LOOK_MS);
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
      await later(w, RUN_LOOK_MS);
    });
    assert.equal((await review(w)).reason, "no-consent");
    assert.equal(run.stopped, true);
  });

  /** Lets `ms` pass, one look after the other. */
  const pass = async (w: World, ms: number): Promise<void> => {
    for (let gone = 0; gone < ms; gone += RUN_LOOK_MS) await later(w, RUN_LOOK_MS);
  };

  it("goes on through an outage while nothing speaks against consent", async () => {
    const w = world();
    const run = script(w, async () => {
      w.host.fail("prs.get", "transient");
      await pass(w, 4 * CONSENT_LOOK_MS);
      w.host.clearFailures();
    });
    assert.equal((await review(w)).reason, "review-pass");
    assert.equal(run.stopped, false);
  });

  it("goes back to the queue when an event could not be checked for five minutes", async () => {
    const breaks: readonly ((w: World) => void)[] = [
      (w) => w.host.fail("prs.get", "transient"),
      (w) => w.host.fail("comments.list", "transient"),
      (w) => w.host.rateLimit("prs.get", new Date(w.clock.now().getTime() + 3_600_000)),
    ];
    for (const broken of breaks) {
      const w = world();
      const run = script(w, async (signal) => {
        broken(w);
        await event(w, "pr.unlabeled");
        await pass(w, CONSENT_LOOK_MS);
        assert.equal(signal.aborted, false);
        await later(w, RUN_LOOK_MS);
        w.host.clearFailures();
      });
      await assert.rejects(review(w), RunnersPausedError);
      assert.equal(run.stopped, true);
      assert.deepEqual([w.verdicts.rows, w.posted()], [[], []]);
      const stopped = w.log.events.filter(({ name }) => name === "run.stopped");
      assert.deepEqual(
        stopped.map(({ fields }) => fields),
        [{ reason: "consent-unreadable" }],
      );
    }
  });
});

const F1: Finding = {
  id: "F1",
  severity: "MAJOR",
  title: "Off by one",
  body: "The loop stops early.",
  file: "src/widget.ts",
  line: 2,
};

const fixed = answer((request) => ({
  summary: "Fixed the loop bound.",
  startHead: request.headSha,
  commits: ["c".repeat(40)],
  dispositions: [
    {
      finding: "F1",
      kind: "fixed",
      sha: "c".repeat(40),
      test: "test/widget.test.ts",
      testName: "counts",
    },
  ],
  evidence: [{ command: "pnpm test", outcome: "passed" }],
  threadReplies: [],
}));

/** An opted-in pull request whose head has one open finding, ready for the fixer. */
async function withFinding(w: World): Promise<void> {
  await w.verdicts.record({
    ...{ threadKey: THREAD, headSha: w.head(), source: "internal", verdict: "changes", cycle: 1 },
    detail: { ...verdictDetail("Problems found.", [F1], false), ...ON_MAIN },
  });
}

const fix = (w: World): Promise<OutcomeWithFollowUps> => {
  const handler = registerHandlers(w.deps).get("run.fixer");
  assert.ok(handler);
  return Promise.resolve(handler(w.context("run.fixer")));
};

describe("a pull request that is merged or closed while a run goes on", () => {
  for (const mode of ["live", "shadow"] as const) {
    it(`ends a review when the pull request is merged (${mode})`, async () => {
      const w = world();
      w.harness.mode = mode;
      const run = script(w, async () => {
        w.host.editPr(w.pr, { state: "merged" }, "alice");
        await event(w, "pr.closed");
        await later(w, RUN_LOOK_MS);
      });
      const outcome: OutcomeWithFollowUps = await review(w);
      assert.equal(run.stopped, true);
      assert.deepEqual([outcome.kind, outcome.reason], ["superseded", "pr-closed"]);
      assert.equal(outcome.summary, "the pull request is merged");
      assert.deepEqual(outcome.followUps ?? [], []);
      assert.deepEqual([w.verdicts.rows, w.posted()], [[], []]);
      assert.equal(w.budget.settled.length, 1, "what it used is counted");
      assert.equal(w.checkouts.released, 1);
      assert.deepEqual(
        w.log.events.filter(({ name }) => name === "run.stopped").map(({ fields }) => fields),
        [{ reason: "pr-closed" }],
      );
    });

    it(`ends a fix when the pull request is closed, and keeps the work (${mode})`, async () => {
      const w = world();
      w.harness.mode = mode;
      await withFinding(w);
      let stopped = false;
      w.agents.script(async (_runner, request) => {
        w.host.editPr(w.pr, { state: "closed" }, "alice");
        await event(w, "pr.closed");
        await later(w, RUN_LOOK_MS);
        stopped = request.signal?.aborted === true;
        return fixed(_runner, request);
      });
      const outcome = await fix(w);
      assert.equal(stopped, true);
      assert.deepEqual([outcome.kind, outcome.reason], ["superseded", "pr-closed"]);
      assert.equal(outcome.summary, "the pull request is closed");
      assert.deepEqual(outcome.followUps ?? [], []);
      assert.ok(!w.fixCheckouts.calls.some((call) => call.startsWith("push")));
      assert.deepEqual(w.posted(), []);
      assert.ok(w.fixCheckouts.calls.includes("preserve"), "the paid work is kept as a patch");
      assert.equal(w.fixCheckouts.released, 1);
      assert.equal(w.budget.settled.length, 1, "what it used is counted");
    });
  }

  it("goes on when the pull request cannot be read, and ends once it can be read as merged", async () => {
    const w = world();
    const run = script(w, async (signal) => {
      w.host.editPr(w.pr, { state: "merged" }, "alice");
      await event(w, "pr.closed");
      w.host.fail("prs.get", "transient", { times: 1 });
      await later(w, RUN_LOOK_MS);
      assert.equal(signal.aborted, false);
      assert.ok(w.log.events.some(({ name }) => name === "run.look.warn"));
      await later(w, RUN_LOOK_MS);
      assert.equal(signal.aborted, false, "a failed read is not repeated at once");
      await later(w, CONSENT_RETRY_MS);
    });
    const outcome = await review(w);
    assert.equal(run.stopped, true);
    assert.equal(outcome.reason, "pr-closed");
    assert.equal(outcome.summary, "the pull request is merged");
    assert.deepEqual(w.posted(), []);
  });

  it("finds a merge without its event after five minutes, and asks nothing before", async () => {
    const w = world();
    const run = script(w, async (signal) => {
      w.host.editPr(w.pr, { state: "merged" }, "alice");
      const before = reads(w);
      for (let ms = RUN_LOOK_MS; ms < CONSENT_LOOK_MS; ms += RUN_LOOK_MS) {
        await later(w, RUN_LOOK_MS);
      }
      assert.deepEqual([signal.aborted, reads(w) - before], [false, 0]);
      await later(w, RUN_LOOK_MS);
    });
    assert.equal((await review(w)).reason, "pr-closed");
    assert.equal(run.stopped, true);
  });

  it("goes on when the pull request was closed and is open again, at one look a minute", async () => {
    const w = world();
    const run = script(w, async () => {
      await event(w, "pr.closed");
      const before = reads(w);
      for (let ms = 0; ms < 2 * CONSENT_RETRY_MS; ms += RUN_LOOK_MS) await later(w, RUN_LOOK_MS);
      assert.equal(reads(w) - before, 2);
    });
    assert.equal((await review(w)).reason, "review-pass");
    assert.equal(run.stopped, false);
  });

  it("goes on while the pull request is only a draft", async () => {
    const w = world();
    const run = script(w, async () => {
      w.host.editPr(w.pr, { draft: true }, "alice");
      await later(w, CONSENT_LOOK_MS);
    });
    assert.equal((await review(w)).reason, "review-pass");
    assert.equal(run.stopped, false);
    assert.equal(w.posted().length, 1);
  });

  for (const mode of ["live", "shadow"] as const) {
    it(`pushes and posts nothing when the pull request is closed during the checks (${mode})`, async () => {
      const w = world();
      w.harness.mode = mode;
      await withFinding(w);
      let stopped = false;
      w.fixCheckouts.checkRuns = [{ kind: "none" }];
      w.fixCheckouts.duringChecks = async (signal) => {
        w.host.editPr(w.pr, { state: "closed" }, "alice");
        await event(w, "pr.closed");
        await later(w, RUN_LOOK_MS);
        stopped = signal.aborted;
      };
      w.agents.script(fixed);
      const outcome = await fix(w);
      assert.equal(stopped, true);
      assert.equal(outcome.reason, "pr-closed");
      assert.equal(outcome.summary, "the pull request is closed");
      assert.ok(!w.fixCheckouts.calls.some((call) => call.startsWith("push")));
      assert.deepEqual(w.posted(), []);
      assert.ok(w.fixCheckouts.calls.includes("preserve"));
      assert.equal(w.fixCheckouts.released, 1);
    });
  }
});

describe("watchRuns", () => {
  const watch = (w: World, ...checks: RunCheck[]) =>
    watchRuns(
      w.deps,
      w.context(KIND),
      checks.map((check) => () => check),
    );
  const fine = (): Promise<null> => Promise.resolve(null);
  const paused = new RunnersPausedError("the mode changed", new Date(0));
  const stop = (): Promise<RunStop> => Promise.resolve({ reason: "mode-changed", error: paused });

  it("ends the run with the error of the check, whether the run gives something back or throws", async () => {
    const w = world();
    const watched = watch(w, fine, stop);
    const ended = await watched(async (signal) => {
      await later(w, RUN_LOOK_MS);
      return signal.aborted;
    });
    assert.deepEqual(ended, { value: true, stopped: paused });
    const logged = w.log.events.filter(({ name }) => name === "run.stopped");
    assert.deepEqual(
      logged.map(({ fields }) => fields),
      [{ reason: "mode-changed" }],
    );
    const thrown = watched(async (signal) => {
      await later(w, RUN_LOOK_MS);
      signal.throwIfAborted();
    });
    await assert.rejects(thrown, (error) => error === paused);
  });

  it("passes a stop of the job itself on to the run at once", async () => {
    const w = world();
    const job = new AbortController();
    const watched = watchRuns(w.deps, { ...w.context(KIND), signal: job.signal }, []);
    const ended = await watched((signal) => {
      job.abort();
      return Promise.resolve(signal.aborted);
    });
    assert.deepEqual(ended, { value: true, stopped: null });
  });

  it("asks again after a check that failed, and asks the others meanwhile", async () => {
    const w = world();
    let asked = 0;
    const ended = await watch(
      w,
      () => Promise.reject(new Error("no answer")),
      () => Promise.resolve(((asked += 1), null)),
    )(async (signal) => {
      await later(w, RUN_LOOK_MS);
      await later(w, RUN_LOOK_MS);
      return signal.aborted;
    });
    assert.deepEqual([ended, asked], [{ value: false, stopped: null }, 2]);
  });

  it("leaves a lost lease what it is, and asks nothing once the run is over", async () => {
    const w = world();
    let asked = 0;
    const lost = watch(
      w,
      () => ((asked += 1), stop()),
    )(async () => {
      await later(w, RUN_LOOK_MS);
      throw new LeaseLostError();
    });
    await assert.rejects(lost, LeaseLostError);
    await later(w, 10 * RUN_LOOK_MS);
    assert.equal(asked, 1);
  });
});
