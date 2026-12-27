import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { JOB_KINDS } from "../../../src/core/types.js";
import type { HandlerContext, JobKind } from "../../../src/core/types.js";
import { effect, markDone } from "../../../src/pipeline/handlers/effect.js";
import type { OwnershipGrant } from "../../../src/pipeline/handlers/deps.js";
import { HANDLER_FACTORIES, UNHANDLED_REASON } from "../../../src/pipeline/handlers/registry.js";
import { notImplemented, registerHandlers } from "../../../src/pipeline/handlers/registry.js";
import { firstStage, stageAfter, stepJob } from "../../../src/pipeline/handlers/stages.js";
import { postOnce } from "../../../src/pipeline/handlers/post.js";
import { BOB, createHarness } from "./harness.js";
import type { Harness } from "./harness.js";

describe("handler registry", () => {
  it("registers exactly one handler for every job kind", () => {
    const registry = registerHandlers(createHarness().deps);
    assert.deepEqual([...registry.kinds()].sort(), [...JOB_KINDS].sort());
    assert.deepEqual(Object.keys(HANDLER_FACTORIES).sort(), [...JOB_KINDS].sort());
  });

  it("ends an event kind nobody implements as ignored/unhandled with a log event, never as done", async () => {
    const kind: JobKind = "reconcile.repo";
    const harness = createHarness({ factories: { [kind]: notImplemented(kind) } });
    const pr = harness.addOptedInPr();
    const report = await harness.run(harness.jobFor(kind, pr.ref));
    assert.equal(report.result, "ignored");
    assert.equal(report.job.outcome?.reason, UNHANDLED_REASON);
    const logged = harness.log.events.filter((entry) => entry.name === "handler.unhandled");
    assert.equal(logged.length, 1);
    assert.equal(logged[0]?.fields["kind"], kind);
    assert.deepEqual(harness.host.writes(), []);
  });

  it("fails a run.* step nobody implements, with exactly one notice job behind it", async () => {
    const kind: JobKind = "run.update-branch";
    const harness = createHarness({ factories: { [kind]: notImplemented(kind) } });
    const pr = harness.addOptedInPr();
    const report = await harness.run(harness.jobFor(kind, pr.ref));
    assert.equal(report.result, "failed");
    assert.equal(report.job.state, "failed");
    assert.equal(report.job.outcome?.reason, UNHANDLED_REASON);
    assert.deepEqual(
      report.queued.map((job) => [job.kind, job.payload["failedKind"], job.payload["reason"]]),
      [["run.notice", kind, UNHANDLED_REASON]],
    );
  });

  it("handles external review, the gate and the merge without any override", async () => {
    for (const kind of ["run.external-review", "run.merge"] as const) {
      const harness = createHarness({ stages: { internal: "off", external: "required" } });
      const pr = harness.addOptedInPr();
      const report = await harness.run(harness.jobFor(kind, pr.ref, { headSha: pr.headSha }));
      const reason = kind === "run.merge" ? "gate-not-configured" : "external-not-configured";
      assert.equal(report.job.outcome?.reason, reason);
      assert.deepEqual(
        report.queued.map((job) => [job.kind, job.payload["reason"]]),
        [["run.notice", reason]],
      );
    }
  });

  it("runs a replaced handler through the real job runner and stores its follow-ups with the ending", async () => {
    const harness = createHarness({
      factories: {
        "pr.opened": (deps) => (ctx) =>
          Promise.resolve({
            kind: "done",
            summary: `routed by ${deps.forges.defaultForgeId}`,
            followUps: [stepJob("run.merge", ctx.job.threadKey, "abc123")],
          }),
      },
    });
    const pr = harness.addOptedInPr();
    const report = await harness.run(harness.jobFor("pr.opened", pr.ref));
    assert.equal(report.result, "done");
    assert.equal(report.job.outcome?.summary, "routed by main");
    assert.deepEqual(
      report.queued.map((job) => [job.kind, job.threadKey, job.payload]),
      [["run.merge", harness.threadKey(pr.ref), { headSha: "abc123" }]],
    );
  });

  it("builds an opted-in pull request whose consent reads as granted", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    assert.equal((await harness.deps.readConsent(pr.ref)).reason, "granted");
    harness.host.editPr(pr.ref, { labels: [] });
    assert.equal((await harness.deps.readConsent(pr.ref)).reason, "not-opted-in");
  });
});

describe("stage order", () => {
  it("picks the first stage configuration leaves on, and never one it turned off", () => {
    assert.equal(firstStage({ internal: "required", external: "required" }), "run.internal-review");
    assert.equal(firstStage({ internal: "advisory", external: "off" }), "run.internal-review");
    assert.equal(firstStage({ internal: "off", external: "advisory" }), "run.measure");
    assert.equal(firstStage({ internal: "off", external: "off" }), "run.merge");
  });

  it("moves to the next enabled stage and ends after the gate", () => {
    const both = { internal: "required", external: "required" } as const;
    const noExternal = { internal: "required", external: "off" } as const;
    assert.equal(stageAfter("run.internal-review", both), "run.external-review");
    assert.equal(stageAfter("run.internal-review", noExternal), "run.merge");
    assert.equal(stageAfter("run.external-review", both), "run.merge");
    assert.equal(stageAfter("run.merge", both), null);
  });

  it("keys a step without the head so a newer head replaces a queued step", () => {
    assert.deepEqual(stepJob("run.fixer", "octo-org/widgets#7", "abc"), {
      kind: "run.fixer",
      threadKey: "octo-org/widgets#7",
      dedupeKey: "octo-org/widgets#7:run.fixer",
      payload: { headSha: "abc" },
    });
  });
});

describe("effect and scope helpers", () => {
  function claimed(harness: Harness, threadKey: string): HandlerContext {
    const at = harness.clock.now();
    const lease = { jobId: "1", workerId: "host-a:1:g1", attempt: 1 };
    return {
      job: {
        id: lease.jobId,
        kind: "run.notice",
        dedupeKey: `${threadKey}:test`,
        threadKey,
        payload: {},
        state: "claimed",
        attempts: 1,
        availableAt: at,
        claimedBy: lease.workerId,
        claimedAt: at,
        heartbeatAt: at,
        lastActivityAt: null,
        finishedAt: null,
        error: null,
        outcome: null,
        deliveryId: null,
        createdAt: at,
      },
      lease,
      heartbeat: () => Promise.resolve(),
      activity: () => undefined,
      log: harness.log,
      signal: new AbortController().signal,
      clock: harness.clock,
    };
  }

  function setup(options: Parameters<typeof createHarness>[0] = {}) {
    const harness = createHarness(options);
    const pr = harness.addOptedInPr();
    const host = harness.deps.forges.get(pr.ref.repo.forgeId);
    const threadKey = harness.threadKey(pr.ref);
    const known = { permissions: undefined, roles: new Map() };
    const scope = { host, repo: pr.ref.repo, pr: pr.ref, epoch: 1, ...known };
    const settings = harness.settings;
    assert.ok(settings);
    const post = (key = "k1") =>
      postOnce(
        harness.deps,
        claimed(harness, threadKey),
        { ...scope, settings },
        {
          threadKey,
          effectKind: "test.post",
          effectKey: key,
          body: "Hello from the host.",
          isThisPost: (comment) => comment.body === "Hello from the host.",
        },
      );
    return { harness, pr, post, threadKey, scope };
  }

  it("posts once however often it is asked", async () => {
    const { harness, post } = setup();
    assert.equal(await post(), "posted");
    assert.equal(await post(), "already");
    assert.equal(harness.host.callsTo("comments.post").length, 1);
  });

  it("settles an unknown outcome by reading the bot's own comment back, never by posting again", async () => {
    const { harness, pr, post, threadKey } = setup();
    const target = { kind: "pr" as const, ...pr.ref };
    // An earlier attempt sent the post and crashed before recording it.
    harness.effects.seed(threadKey, "test.post", "k1", "attempted");
    await harness.host.comments.post(target, "Hello from the host.");
    harness.host.clearCalls();
    assert.equal(await post(), "already");
    assert.equal(harness.host.callsTo("comments.post").length, 0);
  });

  it("posts again only after two spaced reads found nothing, for each attempt", async () => {
    const { harness, pr, post } = setup();
    const missing = { name: "PostUnsettledError" };
    harness.host.fail("comments.post", "transient", { times: 2 });
    const sent = (): number => harness.host.callsTo("comments.post").length;
    await assert.rejects(post());
    for (const calls of [1, 2]) {
      await assert.rejects(post(), missing, "one empty read is no proof");
      harness.clock.advance(29_000);
      await assert.rejects(post(), missing, "nor is a second one right after it");
      assert.equal(sent(), calls);
      harness.clock.advance(1_000);
      if (calls === 1) await assert.rejects(post(), "sent again, and lost again");
    }
    assert.equal(await post(), "posted");
    assert.equal(sent(), 3);
    assert.equal(harness.host.peekComments({ kind: "pr", ...pr.ref }).length, 1);
  });

  it("finds a post that the code host shows a moment later", async () => {
    const { harness, pr, post, threadKey } = setup();
    harness.effects.seed(threadKey, "test.post", "k1", "attempted");
    await assert.rejects(post(), { name: "PostUnsettledError" });
    harness.clock.advance(45_000);
    await harness.host.comments.post({ kind: "pr", ...pr.ref }, "Hello from the host.");
    assert.equal(await post(), "already");
    assert.equal(harness.host.callsTo("comments.post").length, 1);
  });

  it("does not take somebody else's copy of the text as proof", async () => {
    const { harness, pr, post, threadKey } = setup();
    harness.host.addComment({ kind: "pr", ...pr.ref }, BOB, "Hello from the host.");
    harness.effects.seed(threadKey, "test.post", "k1", "attempted");
    await assert.rejects(post(), { name: "PostUnsettledError" });
    harness.clock.advance(45_000);
    assert.equal(await post(), "posted");
  });

  it("does not post again beside the same text whose author the code host does not name", async () => {
    const { harness, pr, post, threadKey } = setup();
    harness.host.addComment({ kind: "pr", ...pr.ref }, { login: "" }, "Hello from the host.");
    harness.effects.seed(threadKey, "test.post", "k1", "attempted");
    await assert.rejects(post(), { name: "PostUnsettledError" });
    harness.clock.advance(45_000);
    await assert.rejects(post(), { name: "EffectUnsettledError", retryClass: "fatal" });
    assert.equal(harness.host.callsTo("comments.post").length, 0);
  });

  it("never posts on a pull request that is not opted in", async () => {
    const { harness, pr, post } = setup();
    harness.host.editPr(pr.ref, { labels: [] });
    assert.equal(await post(), "no-consent");
    assert.deepEqual(harness.host.writes(), []);
  });

  it("in shadow mode logs effect.would, sends nothing and records the effect flagged as shadow", async () => {
    const { harness, post } = setup();
    harness.mode = "shadow";
    assert.equal(await post(), "shadowed");
    assert.equal(await post(), "already", "a repeat behaves as it does live");
    assert.deepEqual(harness.host.writes(), []);
    assert.deepEqual(
      harness.effects.all().map((row) => [row.key, row.state, row.detail]),
      [["k1", "confirmed", { shadow: true, text: "Hello from the host." }]],
    );
    assert.ok(harness.log.names().includes("effect.would"));
    harness.mode = "live";
    assert.equal(await post(), "posted", "a shadow row never stands for a real write");
    assert.equal(await post(), "already");
    assert.equal(harness.host.writes().length, 1);
  });

  it("settles a live attempt by reading the forge when the mode flipped to shadow, and never sends it twice", async () => {
    const { harness, pr, post, threadKey, scope } = setup();
    const target = { kind: "pr" as const, ...pr.ref };
    const rows = () => harness.effects.all().map((row) => [row.key, row.state, row.detail]);
    // Sent while live, then the process died before recording it; an operator switches to shadow.
    harness.effects.seed(threadKey, "test.post", "k1", "attempted");
    await harness.host.comments.post(target, "Hello from the host.");
    harness.mode = "shadow";
    const key = { threadKey, kind: "test.post", key: "k1" };
    await assert.rejects(markDone(harness.deps, scope, key), { name: "EffectUnsettledError" });
    assert.deepEqual(rows(), [["k1", "attempted", null]], "an open attempt is not overwritten");
    assert.equal(await post(), "already");
    assert.deepEqual(rows(), [["k1", "confirmed", null]], "proved by a read, so not a shadow row");
    harness.mode = "live";
    assert.equal(await post(), "already");
    assert.equal(harness.host.callsTo("comments.post").length, 1, "one comment in all");
  });

  it("settles a write the mode changed under, in both directions", async () => {
    for (const from of ["live", "shadow"] as const) {
      const { harness, pr, threadKey, scope } = setup();
      const target = { kind: "pr" as const, ...pr.ref };
      const lease = { jobId: "1", workerId: "host-a:1:g1", attempt: 1 };
      const sent = () => harness.host.callsTo("comments.post").length;
      const run = (fn: () => Promise<void>) =>
        effect(
          harness.deps,
          { lease },
          scope,
          { threadKey, kind: "test.void", key: "k1" },
          fn,
          () => Promise.resolve({ happened: sent() > 0 }),
        );
      // Returns nothing, so the result itself cannot say whether it was held back.
      const post = async () => void (await scope.host.comments.post(target, "Hello."));
      harness.mode = from;
      const flipped = run(async () => {
        if (from === "shadow") harness.mode = "live";
        await post();
        harness.mode = from === "live" ? "shadow" : "live";
      });
      await assert.rejects(flipped, { name: "TransientError" }, from);
      assert.equal(sent(), 1);
      assert.deepEqual(await run(post), { status: "already" });
      harness.mode = "live";
      assert.deepEqual(await run(post), { status: "already" });
      assert.equal(sent(), 1, `${from}: sent once in all`);
    }
  });

  it("settles an open attempt with the caller's probe before a state is recorded", async () => {
    for (const [happened, mode, detail] of [
      [true, "live", { from: "b" }],
      [true, "shadow", { from: "b" }],
      [false, "live", { from: "b" }],
      [false, "shadow", { from: "b", shadow: true }],
    ] as const) {
      const { harness, threadKey, scope } = setup();
      const key = { threadKey, kind: "test.state", key: "k1" };
      // Worker A died between its request and the record of it.
      harness.effects.seed(threadKey, key.kind, key.key, "attempted");
      harness.mode = mode;
      const probe = () => Promise.resolve({ happened });
      await markDone(harness.deps, scope, key, { from: "b" }, probe);
      const row = await harness.effects.get(threadKey, key.kind, key.key);
      assert.deepEqual([row?.state, row?.detail], ["confirmed", detail]);
    }
  });

  it("ends an attempt nothing can settle with one failure notice, not with retries", async () => {
    for (const via of ["markDone", "effect"] as const) {
      const lease = { jobId: "1", workerId: "host-b:1:g1", attempt: 1 };
      const harness: Harness = createHarness({
        factories: {
          "run.fixer": (deps) => async (ctx) => {
            const threadKey = ctx.job.threadKey ?? "";
            const key = { threadKey, kind: "test.state", key: "k1" };
            const scope = { host: deps.forges.get(pr.ref.repo.forgeId), repo: pr.ref.repo };
            if (via === "markDone") await markDone(deps, scope, key);
            else {
              const target = { ...scope, epoch: 1 };
              await effect(deps, { lease }, target, key, () => Promise.resolve());
            }
            return { kind: "done", summary: "recorded" };
          },
        },
      });
      const pr = harness.addOptedInPr();
      harness.effects.seed(harness.threadKey(pr.ref), "test.state", "k1", "attempted");
      const report = await harness.run(harness.jobFor("run.fixer", pr.ref));
      assert.equal(report.result, "failed", via);
      assert.deepEqual(
        report.queued.map((job) => job.kind),
        ["run.notice"],
        `${via}: one notice and no retry`,
      );
    }
  });

  it("never confirms over a key another worker has just reserved", async () => {
    for (const mode of ["live", "shadow"] as const) {
      // Worker A holds the key; worker B wants to record the same state.
      const { harness, threadKey, scope } = setup();
      harness.mode = mode;
      const key = { threadKey, kind: "test.state", key: "k1" };
      await harness.effects.reserve(threadKey, key.kind, key.key);
      await assert.rejects(markDone(harness.deps, scope, key), { name: "TransientError" });
      assert.equal((await harness.effects.get(threadKey, key.kind, key.key))?.state, "reserved");
      assert.ok(await harness.effects.markAttempted(threadKey, key.kind, key.key), "A goes on");
    }
  });

  it("shadow mode does not flag a key another worker reserved after the write was held back", async () => {
    const { harness, pr, post, threadKey } = setup();
    harness.mode = "shadow";
    const { effects } = harness;
    const release = effects.release.bind(effects);
    // Worker A takes the key in the moment worker B gives it back.
    effects.release = async (...args) => {
      const released = await release(...args);
      await effects.reserve(threadKey, "test.post", "k1");
      return released;
    };
    await assert.rejects(post(), { name: "TransientError" });
    effects.release = release;
    const row = await effects.get(threadKey, "test.post", "k1");
    assert.deepEqual([row?.state, row?.detail], ["reserved", null]);
    // A is live: its write counts, and nobody sends it again.
    harness.mode = "live";
    assert.ok(await effects.markAttempted(threadKey, "test.post", "k1"));
    await harness.host.comments.post({ kind: "pr", ...pr.ref }, "Hello from the host.");
    await effects.confirm(threadKey, "test.post", "k1");
    assert.equal(await post(), "already");
    assert.equal(harness.host.callsTo("comments.post").length, 1);
  });

  it("refuses to write when ownership is lost or the lease is gone", async () => {
    const lost = setup({ overrides: { mayAct: () => Promise.reject(new Error("unreadable")) } });
    assert.equal(await lost.post(), "not-owned");
    assert.deepEqual(lost.harness.host.writes(), []);
    // Another instance took the repository over after this job started: the epoch moved on.
    const taken = setup();
    taken.harness.epoch = 2;
    assert.equal(await taken.post(), "not-owned");
    assert.deepEqual(taken.harness.host.writes(), []);
    assert.deepEqual(taken.harness.effects.all(), [], "the key is free for the new owner");
    // A seam that knows no epoch grants nothing: two missing epochs are not "the same epoch".
    const lease = { jobId: "1", workerId: "host-a:1:g1", attempt: 1 };
    for (const epoch of [null, undefined, 0, Number.NaN]) {
      const grant = { allowed: true, epoch } as unknown as OwnershipGrant;
      const vague = setup({ overrides: { mayAct: () => Promise.resolve(grant) } });
      const scope = { ...vague.scope, epoch: epoch as unknown as number };
      const key = { threadKey: vague.threadKey, kind: "test.post", key: "k1" };
      const send = () => Promise.reject(new Error("must not run"));
      const result = await effect(vague.harness.deps, { lease }, scope, key, send);
      assert.deepEqual(result, { status: "not-owned" });
    }
    const reaped = setup();
    reaped.harness.effects.leaseLost = true;
    await assert.rejects(reaped.post(), { name: "LeaseLostError" });
    assert.deepEqual(reaped.harness.host.writes(), []);
  });
});
