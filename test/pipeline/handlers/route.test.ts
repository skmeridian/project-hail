import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertCoverage } from "../../../src/core/coverage.js";
import type { PrRef } from "../../../src/forge/types.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { ALICE, BOB, BOT, createHarness } from "./harness.js";
import type { Harness } from "./harness.js";
import { assertShadowParity } from "./parity.js";

/** The single state of a thread, per the liveness invariant. */
async function stateOf(harness: Harness, pr: PrRef): Promise<string> {
  const threadKey = harness.threadKey(pr);
  const head = harness.host.peekPr(pr).headSha;
  const terminal = await harness.effects.has(threadKey, TERMINAL_NOTICE_EFFECT, head);
  const report = assertCoverage({
    threads: [{ threadKey, head }],
    jobs: await harness.store.list({ threadKey, states: ["queued", "claimed"] }),
    waits: await harness.waits.list(threadKey),
    notices: terminal ? [{ threadKey, head, terminal: true }] : [],
    now: harness.clock.now(),
  });
  assert.equal(report.ok, true, "no wait needs repair");
  return report.threads[0]?.state ?? "uncovered";
}

const BY_BOB = { author: BOB.login, authorId: "u-bob" };
const kinds = (jobs: readonly { kind: string }[]): string[] => jobs.map((job) => job.kind);

describe("router", () => {
  it("enqueues the first stage with the thread key and the head the forge reports, not the payload's", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    const report = await harness.run(harness.jobFor("pr.labeled", pr.ref, { headSha: "stale" }));
    assert.equal(report.result, "done");
    assert.deepEqual(
      report.queued.map((job) => [job.kind, job.threadKey, job.payload["headSha"]]),
      [["run.internal-review", harness.threadKey(pr.ref), pr.headSha]],
    );
    assert.equal((await harness.threads.get(harness.threadKey(pr.ref)))?.headSha, pr.headSha);
    assert.equal(await stateOf(harness, pr.ref), "job");
    assert.deepEqual(harness.host.writes(), []);
  });

  it("drops an event caused by the bot's own account, by account id, before any forge call", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    // The login is somebody else's; the id is the bot's. The id decides.
    const job = harness.jobFor("pr.labeled", pr.ref, { author: "mona", authorId: BOT.id ?? "" });
    const report = await harness.run(job);
    assert.equal(report.job.outcome?.reason, "self-event");
    assert.deepEqual(harness.host.calls, []);
    assert.deepEqual(report.queued, []);
    // A human with the bot's login but another id is not the bot.
    const human = harness.jobFor("pr.edited", pr.ref, {
      author: BOT.login,
      authorId: BOB.id ?? "",
    });
    assert.equal((await harness.run(human)).result, "done");
  });

  it("does nothing for a repository the ownership seam denies, throws on, or that is not configured", async () => {
    for (const [mayAct, result] of [
      [() => Promise.resolve({ allowed: false as const }), "ignored"],
      // Not known to be somebody else's work for good: the job is put back.
      [() => Promise.resolve({ allowed: false as const, notNow: true }), "requeued"],
      [() => Promise.reject(new Error("lease table unreadable")), "requeued"],
    ] as const) {
      const harness = createHarness({ overrides: { mayAct } });
      const pr = harness.addOptedInPr();
      harness.host.clearCalls();
      const report = await harness.run(harness.jobFor("pr.opened", pr.ref));
      assert.equal(report.result, result);
      if (result === "ignored") assert.equal(report.job.outcome?.reason, "not-owned");
      assert.deepEqual(harness.host.calls, []);
      assert.equal(report.queued.length, result === "ignored" ? 0 : 1);
    }
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    harness.settings = null;
    const report = await harness.run(harness.jobFor("pr.opened", pr.ref));
    assert.equal(report.job.outcome?.reason, "repo-not-configured");
    assert.deepEqual(report.queued, []);
  });

  it("logs and counts each event of an unconfigured repository, whatever the ownership seam says", async () => {
    const harness = createHarness({
      overrides: { mayAct: () => Promise.resolve({ allowed: false as const }) },
    });
    const pr = harness.addOptedInPr();
    harness.settings = null;
    harness.host.clearCalls();
    const report = await harness.run(harness.jobFor("pr.opened", pr.ref));
    assert.equal(report.job.outcome?.reason, "repo-not-configured");
    const logged = harness.log.events.filter((entry) => entry.name === "repo.unconfigured.warn");
    assert.equal(logged.length, 1);
    assert.equal(logged[0]?.fields["repo"], "octo-org/widgets");
    assert.deepEqual(
      harness.metrics.filter((entry) => entry.includes("unconfigured")),
      ["hail_unconfigured_repo_events_total{}"],
    );
    assert.deepEqual(harness.host.calls, []);
  });

  it("enqueues nothing without consent and stands the thread down when consent is withdrawn", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    await harness.run(harness.jobFor("pr.labeled", pr.ref));
    assert.notEqual(await harness.optIns.get(harness.threadKey(pr.ref)), null);
    harness.host.editPr(pr.ref, { labels: [] });
    const report = await harness.run(harness.jobFor("pr.unlabeled", pr.ref));
    assert.equal(report.result, "ignored");
    assert.equal(report.job.outcome?.reason, "no-consent");
    assert.deepEqual(report.queued, [], "the queued review was superseded");
    assert.equal(await harness.optIns.get(harness.threadKey(pr.ref)), null);
  });

  it("records who applied the opt-in label and when, and opts in without a name when nobody is named", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    const threadKey = harness.threadKey(pr.ref);
    const { consent } = harness.settings ?? {};
    assert.ok(consent?.mode === "label");
    const target = { kind: "pr" as const, ...pr.ref };
    const grant = await harness.host.editHistory?.labelAppliedBy?.(target, consent.label);
    assert.ok(grant?.actor.id !== undefined);
    await harness.run(harness.jobFor("pr.labeled", pr.ref));
    assert.equal(harness.optIns.openedBy.get(threadKey), grant.actor.id);
    const said = harness.log.events.filter(({ name }) => name === "consent.opted-in");
    assert.deepEqual(
      said.map(({ fields }) => fields["by"]),
      [grant.actor.id],
    );
    assert.equal((await harness.optIns.get(threadKey))?.at, grant.at);

    const byBranch = createHarness({ settings: { consent: { mode: "branch", pattern: "*" } } });
    const unnamed = byBranch.addOptedInPr({ headBranch: "widget" });
    await byBranch.run(byBranch.jobFor("pr.opened", unnamed.ref));
    assert.notEqual(await byBranch.optIns.get(byBranch.threadKey(unnamed.ref)), null);
    assert.equal(byBranch.optIns.openedBy.size, 0);
  });

  it("treats a label applied by an account that may not opt in as no consent", async () => {
    const harness = createHarness();
    const pr = harness.host.addPr({ author: ALICE });
    harness.host.editPr(pr.ref, { labels: ["bot"] }, BOB);
    const report = await harness.run(harness.jobFor("pr.labeled", pr.ref));
    assert.equal(report.job.outcome?.reason, "no-consent");
    assert.deepEqual(report.job.outcome?.blockers, [
      { id: "consent", detail: "granter-untrusted" },
    ]);
    assert.deepEqual(report.queued, []);
  });

  it("never takes an added label for consent when nobody can say who applied it", async () => {
    // As polling reports it: the event names the label but no account.
    const polled = { label: "bot" };
    const unnamed = createHarness();
    const pr = unnamed.addOptedInPr();
    const history = unnamed.host.editHistory;
    assert.ok(history?.labelAppliedBy !== undefined);
    // The positive control: the same event opts in once the forge names a trusted account.
    const named = createHarness();
    const trusted = named.addOptedInPr();
    await named.run(named.jobFor("pr.labeled", trusted.ref, polled));
    assert.notEqual(await named.optIns.get(named.threadKey(trusted.ref)), null);

    history.labelAppliedBy = () => Promise.resolve(null);
    const report = await unnamed.run(unnamed.jobFor("pr.labeled", pr.ref, polled));
    assert.equal(report.job.outcome?.reason, "no-consent");
    assert.deepEqual(report.job.outcome?.blockers, [
      { id: "consent", detail: "granter-untrusted" },
    ]);
    assert.deepEqual(report.queued, []);
    assert.equal(await unnamed.optIns.get(unnamed.threadKey(pr.ref)), null);
  });

  it("fails closed when consent cannot be read: nothing is enqueued and the job is retried", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    harness.host.fail("editHistory.labelAppliedBy", "transient");
    const report = await harness.run(harness.jobFor("pr.labeled", pr.ref));
    assert.equal(report.result, "retry");
    assert.deepEqual(kinds(report.queued), ["pr.labeled"]);
    assert.equal(await harness.optIns.get(harness.threadKey(pr.ref)), null);
  });

  it("picks the first enabled stage: external review when internal is off, the gate when both are", async () => {
    for (const [stages, expected] of [
      [{ internal: "off", external: "required" }, "run.external-review"],
      [{ internal: "off", external: "off" }, "run.merge"],
      [{ internal: "advisory", external: "required" }, "run.internal-review"],
    ] as const) {
      const harness = createHarness({ stages });
      const pr = harness.addOptedInPr();
      const report = await harness.run(harness.jobFor("pr.opened", pr.ref));
      assert.deepEqual(kinds(report.queued), [expected]);
    }
  });

  it("is idempotent: a duplicated event finds the thread covered and enqueues nothing more", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    await harness.run(harness.jobFor("pr.opened", pr.ref));
    const again = await harness.run(harness.jobFor("pr.synchronize", pr.ref));
    assert.equal(again.job.outcome?.reason, "job");
    assert.deepEqual(kinds(again.queued), ["run.internal-review"]);
  });

  it("restarts at a new head: the stale wait is dropped and the step names the new head", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    const threadKey = harness.threadKey(pr.ref);
    await harness.run(harness.jobFor("pr.opened", pr.ref));
    await harness.store.supersedeQueued(threadKey, "test");
    const later = new Date(harness.clock.now().getTime() + 3_600_000);
    await harness.waits.wait(threadKey, pr.headSha, "checks-pending", ["checks"], later, {
      onExpiry: "notice",
    });
    assert.equal(await stateOf(harness, pr.ref), "wait");
    const head = harness.host.pushHead(pr.ref);
    const report = await harness.run(harness.jobFor("pr.synchronize", pr.ref));
    assert.deepEqual(
      report.queued.map((job) => [job.kind, job.payload["headSha"]]),
      [["run.internal-review", head]],
    );
    assert.deepEqual(await harness.waits.list(threadKey), []);
    assert.equal(await stateOf(harness, pr.ref), "job");
  });

  it("leaves a parked thread parked on an unrelated event and wakes it on its trigger", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    const threadKey = harness.threadKey(pr.ref);
    await harness.run(harness.jobFor("pr.opened", pr.ref));
    await harness.store.supersedeQueued(threadKey, "test");
    const later = new Date(harness.clock.now().getTime() + 3_600_000);
    await harness.waits.wait(threadKey, pr.headSha, "checks-pending", ["checks"], later, {
      followUp: { kind: "run.merge", payload: { headSha: pr.headSha } },
    });
    const review = await harness.run(harness.jobFor("review", pr.ref, BY_BOB, "r1"));
    assert.equal(review.job.outcome?.reason, "wait");
    assert.deepEqual(review.queued, []);
    const checks = await harness.run(harness.jobFor("check_suite", pr.ref));
    assert.deepEqual(kinds(checks.queued), ["run.merge"]);
    assert.equal(await stateOf(harness, pr.ref), "job");
  });

  it("lets a polled event, which names no author, wake a wait, and wakes it once", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    const threadKey = harness.threadKey(pr.ref);
    await harness.run(harness.jobFor("pr.opened", pr.ref));
    await harness.store.supersedeQueued(threadKey, "test");
    const later = new Date(harness.clock.now().getTime() + 3_600_000);
    await harness.waits.wait(threadKey, pr.headSha, "external-pending", ["review"], later, {
      followUp: { kind: "run.merge", payload: { headSha: pr.headSha } },
    });
    const polled = await harness.run(harness.jobFor("review", pr.ref, {}, "r1"));
    assert.deepEqual(kinds(polled.queued), ["run.merge"]);
    const again = await harness.run(harness.jobFor("review", pr.ref, {}, "r2"));
    assert.deepEqual(kinds(again.queued), ["run.merge"], "a duplicate adds nothing");
  });

  it("does not leave a thread to a queued comment or a message that nobody has to act on", async () => {
    for (const [kind, notice, expected] of [
      ["comment", "", true],
      ["run.notice", "resumed", true],
      ["run.notice", "gate-blocked", false],
      ["run.merge", "", false],
    ] as const) {
      const harness = createHarness();
      const pr = harness.addOptedInPr();
      const threadKey = harness.threadKey(pr.ref);
      await harness.run(harness.jobFor("pr.opened", pr.ref));
      await harness.store.supersedeQueued(threadKey, "test");
      await harness.store.enqueue(harness.jobFor(kind, pr.ref, { notice }, "waiting"));
      const event = await harness.run(harness.jobFor("review", pr.ref, BY_BOB, "r1"));
      const planned = kinds(event.queued).includes("run.internal-review");
      assert.equal(planned, expected, `${kind} ${notice}`);
    }
  });

  it("asks the governor about (thread, head, step) and passes no counter of its own", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    const asked: unknown[] = [];
    harness.governor = (question) => {
      asked.push(question);
      return { action: "continue" };
    };
    await harness.run(harness.jobFor("pr.opened", pr.ref));
    assert.deepEqual(asked, [
      {
        threadKey: harness.threadKey(pr.ref),
        headSha: pr.headSha,
        step: "review",
        planning: true,
      },
    ]);
  });

  it("in shadow mode makes the same state transitions as live", async () => {
    await assertShadowParity(async (harness) => {
      const pr = harness.addOptedInPr();
      await harness.run(harness.jobFor("pr.opened", pr.ref));
      harness.host.pushHead(pr.ref);
      await harness.run(harness.jobFor("pr.synchronize", pr.ref));
    });
  });

  it("re-drives a thread nothing carries, and leaves one with a terminal notice to the human", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    const threadKey = harness.threadKey(pr.ref);
    await harness.run(harness.jobFor("pr.opened", pr.ref));
    await harness.store.supersedeQueued(threadKey, "test");
    const orphan = await harness.run(harness.jobFor("review", pr.ref, {}, "r1"));
    assert.deepEqual(kinds(orphan.queued), ["run.internal-review"]);
    await harness.store.supersedeQueued(threadKey, "test");
    await harness.effects.record(threadKey, TERMINAL_NOTICE_EFFECT, pr.headSha);
    const noticed = await harness.run(harness.jobFor("review", pr.ref, {}, "r2"));
    assert.equal(noticed.job.outcome?.reason, "notice");
    assert.deepEqual(noticed.queued, []);
    assert.equal(await stateOf(harness, pr.ref), "notice");
  });

  it("asks the loop governor: stop is one notice job; park is a wait with an expiry and one notice now", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    harness.governor = () => ({
      action: "stop",
      reason: "max-rounds",
      detail: "Round limit reached.",
    });
    const stopped = await harness.run(harness.jobFor("pr.opened", pr.ref));
    assert.deepEqual(
      stopped.queued.map(({ kind, payload }) => [
        kind,
        payload["notice"],
        payload["reason"],
        payload["headSha"],
      ]),
      [["run.notice", "limit-reached", "max-rounds", pr.headSha]],
    );

    const parked = createHarness();
    const other = parked.addOptedInPr();
    const until = new Date(parked.clock.now().getTime() + 86_400_000);
    parked.governor = () => ({
      action: "park",
      reason: "no-progress",
      detail: "No progress.",
      until,
    });
    const report = await parked.run(parked.jobFor("pr.opened", other.ref));
    assert.deepEqual(
      report.queued.map(({ kind, payload }) => [
        kind,
        payload["notice"],
        payload["reason"],
        payload["headSha"],
      ]),
      [["run.notice", "limit-parked", "no-progress", other.headSha]],
      "the park is announced when it happens, not only when the wait runs out",
    );
    const waits = await parked.waits.list(parked.threadKey(other.ref));
    assert.deepEqual(
      waits.map((wait) => [wait.reason, wait.expiresAt, wait.onExpiry]),
      [["no-progress", until, "notice"]],
    );
  });

  it("asks the governor under its own step names", async () => {
    const asked: string[] = [];
    for (const stages of [
      { internal: "required", external: "off" },
      { internal: "off", external: "advisory" },
      { internal: "off", external: "off" },
    ] as const) {
      const harness = createHarness({ stages });
      const pr = harness.addOptedInPr();
      harness.governor = (state) => {
        asked.push(state.step);
        return { action: "continue" };
      };
      await harness.run(harness.jobFor("pr.opened", pr.ref));
    }
    assert.deepEqual(asked, ["review", "external"], "the gate is not a round");
  });

  it("re-reads consent before each state change: withdrawn mid-job, it writes nothing more", async () => {
    // Consent is granted for the first `granted` reads and withdrawn from then on.
    for (const granted of [1, 2, 3, 4]) {
      let reads = 0;
      const harness = createHarness({
        overrides: {
          readConsent: () => {
            reads += 1;
            const still = reads <= granted;
            return Promise.resolve({
              mode: "label",
              granted: still,
              authorTrusted: true,
              reason: still ? "granted" : "not-opted-in",
            });
          },
        },
      });
      const pr = harness.host.addPr({ author: { login: "alice", id: "u-alice" } });
      const threadKey = harness.threadKey(pr.ref);
      const report = await harness.run(harness.jobFor("pr.opened", pr.ref));
      assert.equal(report.job.outcome?.reason, "no-consent", `withdrawn after ${granted} read(s)`);
      assert.deepEqual(report.queued, []);
      assert.equal(await harness.optIns.get(threadKey), null);
      assert.deepEqual(await harness.waits.list(threadKey), []);
    }
  });

  it("does not lift a stop when a listed bot's opt-in fails for a foreign commit", async () => {
    const consent = (reason: "foreign-commit" | "not-opted-in") => ({
      mode: "reviewer" as const,
      granted: false,
      authorTrusted: true,
      reason,
      listedBot: true as const,
    });
    const stopped = async (reason: "foreign-commit" | "not-opted-in") => {
      const harness = createHarness({
        settings: { consent: { mode: "reviewer" } },
        overrides: { readConsent: () => Promise.resolve(consent(reason)) },
      });
      const pr = harness.host.addPr({ author: ALICE });
      const threadKey = harness.threadKey(pr.ref);
      await harness.holds.place(threadKey, "stop:9", "off by command", {
        id: "u-mona",
        login: "mona",
      });
      const report = await harness.run(harness.jobFor("pr.synchronize", pr.ref));
      const active = await harness.holds.active(threadKey);
      return { report, active: active.map((hold) => hold.id) };
    };
    const foreign = await stopped("foreign-commit");
    assert.equal(foreign.report.job.outcome?.reason, "no-consent");
    assert.deepEqual(foreign.report.job.outcome?.blockers, [
      { id: "consent", detail: "foreign-commit" },
    ]);
    assert.deepEqual(foreign.active, ["stop:9"]);
    const gone = await stopped("not-opted-in");
    assert.deepEqual(gone.report.job.outcome?.blockers, [
      { id: "consent", detail: "not-opted-in" },
    ]);
    assert.deepEqual(gone.active, []);
  });

  it("stands down a closed pull request and queues nothing", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    await harness.run(harness.jobFor("pr.opened", pr.ref));
    harness.host.editPr(pr.ref, { state: "closed" });
    const report = await harness.run(harness.jobFor("pr.closed", pr.ref));
    assert.equal(report.job.outcome?.reason, "pr-closed");
    assert.deepEqual(kinds(report.queued), []);
    assert.equal(await harness.optIns.get(harness.threadKey(pr.ref)), null);
    assert.deepEqual([...harness.threads.closed], [harness.threadKey(pr.ref)]);

    harness.host.editPr(pr.ref, { state: "open" });
    await harness.run(harness.jobFor("pr.reopened", pr.ref));
    assert.deepEqual([...harness.threads.closed], [], "open again, so its counts must stay");
  });

  it("ignores an event that names no pull request", async () => {
    const harness = createHarness();
    const report = await harness.run({
      kind: "check_suite",
      threadKey: "octo-org/widgets",
      dedupeKey: "octo-org/widgets:check_suite",
      payload: {},
    });
    assert.equal(report.job.outcome?.reason, "no-thread");
  });
});
