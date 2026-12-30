import assert from "node:assert/strict";
import { test } from "node:test";

import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import { RunnersPausedError, TransientError } from "../../../src/core/types.js";
import { HostError } from "../../../src/forge/types.js";
import type { JobKind } from "../../../src/core/types.js";
import {
  authorsOf,
  recordAuthors,
  startOfOwnPush,
  UPDATE_PUSH_EFFECT,
} from "../../../src/pipeline/handlers/fixAuthor.js";
import type { FixPushOutcome } from "../../../src/pipeline/handlers/fixPorts.js";
import { agentStepDeps } from "../../../src/pipeline/handlers/ports.js";
import { routeHandler } from "../../../src/pipeline/handlers/route.js";
import { HANDLER_FACTORIES } from "../../../src/pipeline/handlers/registry.js";
import { CLEAN_UPDATE_STEP } from "../../../src/pipeline/limits/roundSteps.js";
import { MONA } from "./harness.js";
import { followUpKinds, notices, THREAD, world } from "./support.js";
import type { World, WorldOptions } from "./support.js";

const KIND = "run.update-branch";
const BASE = "b".repeat(40);
const MERGED = "e".repeat(40);

/** A world whose pull request lacks a commit of its base. */
function behind(options: WorldOptions = {}): World {
  const w = world(options);
  w.host.setMergeability(w.pr, { conflicts: "none", behindBase: true });
  return w;
}

/** One job for the head the gate decided at; the current head unless stated. */
function run(w: World, headSha = w.head(), kind: JobKind = KIND): Promise<OutcomeWithFollowUps> {
  return HANDLER_FACTORIES[kind](w.deps)(w.context(kind, { headSha }));
}

const pushes = (w: World): string[] => w.sync.calls.filter((call) => call.startsWith("push"));
const cleanUpdates = (w: World) => w.steps.byHead(THREAD, CLEAN_UPDATE_STEP);

test("merges the base, pushes, and sends the new head to the first stage, without a model", async () => {
  const w = behind();
  const from = w.head();
  const outcome = await run(w);
  assert.equal(outcome.reason, "branch-updated");
  assert.equal(w.head(), MERGED);
  assert.deepEqual(w.sync.calls, [`acquire:${from}`, "mergeBase", "push:send"]);
  assert.equal(w.sync.released, 1);
  assert.deepEqual(
    outcome.followUps?.map((job) => [job.kind, job.payload]),
    [["run.internal-review", { headSha: MERGED }]],
  );
  // The governor is asked about the tip that was merged, and the update is no round by itself.
  assert.deepEqual(w.governor.questions, [
    { threadKey: THREAD, headSha: from, step: "update", baseSha: BASE, conflict: false },
  ]);
  assert.deepEqual(await cleanUpdates(w), { [MERGED]: 1 });
  assert.equal(w.agents.calls.length, 0);
  assert.deepEqual(w.runs.started, []);
});

test("goes to the gate when no review stage is on", async () => {
  const w = behind({ stages: { internal: "off", external: "off" } });
  assert.deepEqual(followUpKinds(await run(w)), ["run.merge"]);
});

test("updates nothing that need not or must not be updated, and the gate looks again later", async (t) => {
  const cases: readonly (readonly [string, (w: World) => void])[] = [
    [
      "contains the base",
      (w) => w.host.setMergeability(w.pr, { conflicts: "none", behindBase: false }),
    ],
    [
      "not known",
      (w) => {
        w.host.setMergeability(w.pr, { conflicts: "none" });
        w.host.fail("prs.behindBase", "forbidden");
      },
    ],
    ["the base has a merge queue", (w) => w.host.enableMergeQueue(w.pr.repo, w.pull().baseBranch)],
    [
      "not needed",
      (w) => {
        if (w.sync.settings) w.sync.settings = { ...w.sync.settings, requireUpToDate: false };
      },
    ],
    [
      "a person updates",
      (w) => {
        if (w.sync.settings) w.sync.settings = { ...w.sync.settings, policy: "require-human" };
      },
    ],
    [
      "git finds the base merged already",
      (w) => {
        w.sync.merged = { kind: "up-to-date", baseSha: BASE };
      },
    ],
    [
      "waits in the merge queue",
      (w) => {
        w.host.enableMergeQueue(w.pr.repo, w.pull().baseBranch);
        w.host.setQueueState(w.pr, "queued");
      },
    ],
  ];
  for (const [name, arrange] of cases) {
    await t.test(name, async () => {
      const w = behind();
      arrange(w);
      const outcome = await run(w);
      assert.deepEqual(followUpKinds(outcome), ["run.merge"]);
      assert.equal(
        outcome.followUps?.[0]?.availableAt?.getTime(),
        w.clock.now().getTime() + 600_000,
      );
      assert.deepEqual(pushes(w), []);
      assert.deepEqual(await cleanUpdates(w), {});
    });
  }
});

test("a gate that keeps asking for an update nobody can make ends in one notice", async () => {
  const w = behind();
  w.sync.merged = { kind: "up-to-date", baseSha: BASE };
  for (let look = 0; look < 3; look += 1) {
    assert.deepEqual(followUpKinds(await run(w)), ["run.merge"]);
  }
  const outcome = await run(w);
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.equal(outcome.reason, "update-no-progress");
});

test("an update that meets a conflict hands it to the resolver step, which ends in one notice", async () => {
  const met = behind();
  met.sync.merged = { kind: "conflict", baseSha: BASE };
  const seen = behind();
  seen.host.setMergeability(seen.pr, { conflicts: "conflicting", behindBase: true });
  const outcomes = [await run(met), await run(seen, seen.head(), "run.resolve-conflict")];
  const [handedOver, told] = outcomes;
  assert.ok(handedOver !== undefined && told !== undefined);
  assert.deepEqual(followUpKinds(handedOver), ["run.resolve-conflict"]);
  const [job] = handedOver.followUps ?? [];
  assert.deepEqual(job?.payload, { headSha: met.head(), conflictMet: true });
  assert.deepEqual(followUpKinds(told), ["run.notice"]);
  assert.equal(told.reason, "not-configured");
  assert.match(JSON.stringify(notices(told)[0]), /settle the conflict and push/u);
  assert.deepEqual([...pushes(met), ...seen.sync.calls], []);
  assert.deepEqual(met.governor.questions, []);
  assert.equal(met.sync.released, 1);

  const gone = await run(behind(), undefined, "run.resolve-conflict");
  assert.equal(gone.reason, "no-conflict");
  assert.deepEqual(followUpKinds(gone), ["run.merge"]);
});

test("at a limit there is one notice and no push", async () => {
  const w = behind();
  w.governor.next = { action: "stop", reason: "update-limit", detail: "Too many updates." };
  const outcome = await run(w);
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.equal(notices(outcome)[0]?.["reason"], "update-limit");
  assert.deepEqual(pushes(w), []);
  assert.equal(w.sync.released, 1);
});

test("never pushes to a fork", async () => {
  const w = behind({ headIsFork: true });
  const outcome = await run(w);
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.equal(outcome.reason, "fork-head");
  assert.deepEqual(w.sync.calls, []);
});

test("never updates a stacked pull request, and pushes nothing when that cannot be read", async (t) => {
  const { headBranch } = behind().pull();
  const refused = async (w: World): Promise<void> => {
    const outcome = await run(w);
    assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
    assert.equal(outcome.reason, "stacked");
    assert.deepEqual(pushes(w), []);
  };
  await t.test("another open one is based on this branch", async () => {
    const w = behind();
    w.host.addPr({ baseBranch: headBranch });
    await refused(w);
    assert.deepEqual(w.sync.calls, []);
  });
  await t.test("it is stacked on during the merge", async () => {
    const w = behind();
    w.sync.onMerged = () => void w.host.addPr({ baseBranch: headBranch });
    await refused(w);
  });
  await t.test("its base is the branch of another open one", async () => {
    const w = behind();
    w.host.addPr({ headBranch: "feature/below" });
    w.host.editPr(w.pr, { baseBranch: "feature/below" });
    await refused(w);
  });
  await t.test("the listing fails", async () => {
    const w = behind();
    w.host.fail("prs.list", "transient");
    await assert.rejects(run(w));
    assert.deepEqual(w.sync.calls, []);
  });
  await t.test(
    "not stacked: a closed one, a fork's branch, a release of the default branch",
    async () => {
      const w = behind();
      w.host.addPr({ baseBranch: headBranch, state: "closed" });
      w.host.addPr({ headBranch: "main", headIsFork: true });
      w.host.addPr({ headBranch: "main", baseBranch: "release" });
      assert.equal((await run(w)).reason, "branch-updated");
    },
  );
});

test("reads consent, ownership and the head again before the push", async (t) => {
  await t.test("consent withdrawn before the job", async () => {
    const w = behind();
    w.revokeConsent();
    const outcome = await run(w);
    assert.equal(outcome.reason, "no-consent");
    assert.deepEqual(outcome.blockers, [{ id: "consent", detail: "not-opted-in" }]);
    assert.deepEqual(w.sync.calls, []);
  });
  await t.test("consent withdrawn during the merge", async () => {
    const w = behind();
    w.sync.onMerged = () => w.revokeConsent();
    const outcome = await run(w);
    assert.equal(outcome.reason, "no-consent");
    assert.deepEqual(followUpKinds(outcome), []);
    assert.deepEqual(pushes(w), []);
  });
  const goesBack = async (w: World, reason: string, kinds: string[]): Promise<void> => {
    const outcome = await run(w);
    assert.equal(outcome.reason, reason);
    assert.deepEqual(followUpKinds(outcome), kinds);
    assert.deepEqual(pushes(w), []);
  };
  await t.test("it points at another base branch since", async () => {
    const w = behind();
    w.sync.onMerged = () => w.host.editPr(w.pr, { baseBranch: "release" });
    await goesBack(w, "base-changed", ["run.merge"]);
  });
  const hold = (w: World) => (): void =>
    w.host.editPr(w.pr, { body: "bot:hold-merge until Friday" });
  await t.test("a hold before the job", async () => {
    const w = behind();
    hold(w)();
    await goesBack(w, "hold", ["run.notice"]);
    assert.deepEqual(w.sync.calls, []);
  });
  await t.test("a person says not now during the merge, or it cannot be read", async () => {
    const w = behind();
    w.sync.onMerged = () => void w.harness.mergeLine.given.set(THREAD, null);
    await goesBack(w, "not-now", ["run.merge"]);
    const before = behind();
    before.harness.mergeLine.given.set(THREAD, null);
    await goesBack(before, "not-now", ["run.merge"]);
    assert.deepEqual(before.sync.calls, [], "no work begins");
    const unread = behind();
    unread.sync.onMerged = () => {
      unread.harness.mergeLine.notNow = () => Promise.reject(new TransientError("invented"));
    };
    await assert.rejects(run(unread));
    assert.deepEqual(pushes(unread), []);
  });
  await t.test("a hold placed during the merge", async () => {
    const w = behind();
    w.sync.onMerged = hold(w);
    await goesBack(w, "hold", ["run.notice"]);
  });
  const sayOff = (w: World) => (): void =>
    void w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
  await t.test("an off nobody handled yet, before the job and during the merge", async () => {
    const before = behind();
    sayOff(before)();
    assert.equal((await run(before)).reason, "no-consent");
    assert.deepEqual(before.sync.calls, []);
    const during = behind();
    during.sync.onMerged = sayOff(during);
    assert.equal((await run(during)).reason, "no-consent");
    assert.deepEqual(pushes(during), []);
  });
  await t.test("the comments cannot be read", async () => {
    const w = behind();
    w.sync.onMerged = () => w.host.fail("comments.list", "transient");
    await assert.rejects(run(w));
    assert.deepEqual(pushes(w), []);
  });
  await t.test("another instance took the repository over", async () => {
    const w = behind();
    w.sync.onMerged = () => {
      w.harness.epoch += 1;
    };
    await assert.rejects(run(w), RunnersPausedError);
    assert.deepEqual(pushes(w), []);
    assert.equal(w.sync.released, 1);
  });
  await t.test("somebody pushed during the merge", async () => {
    const w = behind();
    w.sync.onMerged = () => {
      w.host.pushHead(w.pr, "9".repeat(40));
    };
    const outcome = await run(w);
    assert.equal(outcome.kind, "superseded");
    assert.deepEqual(outcome.followUps?.[0]?.payload, { headSha: "9".repeat(40) });
    assert.deepEqual(pushes(w), []);
  });
});

/** The fields a stop is judged by: the same ones whether the last look was before the push or inside it. */
const shape = (outcome: OutcomeWithFollowUps) => ({
  kind: outcome.kind,
  reason: outcome.reason,
  summary: outcome.summary,
  followUps: followUpKinds(outcome),
});

test("asks again inside the push, after the commits are inspected", async (t) => {
  const like = async (before: (w: World) => void, during: (w: World) => void): Promise<void> => {
    const early = behind();
    early.sync.onMerged = () => before(early);
    const late = behind();
    late.sync.duringInspect = () => during(late);
    const first = await run(early);
    const second = await run(late);
    assert.deepEqual(shape(second), shape(first));
    assert.deepEqual(pushes(late), []);
    assert.notEqual(late.head(), MERGED);
  };
  await t.test("consent withdrawn during the inspection", async () => {
    const take = (w: World): void => w.revokeConsent();
    await like(take, take);
  });
  await t.test("an off written during the inspection", async () => {
    const say = (w: World): void => {
      w.host.addComment({ kind: "pr", ...w.pr }, MONA, "bot:off");
    };
    await like(say, say);
  });
  await t.test("a hold placed during the inspection", async () => {
    const hold = (w: World): void => {
      w.host.editPr(w.pr, { body: "bot:hold-merge until Friday" });
    };
    await like(hold, hold);
  });
  await t.test("the pull request is closed during the inspection", async () => {
    const close = (w: World): void => w.host.editPr(w.pr, { state: "closed" });
    await like(close, close);
  });
  await t.test("the pull request gets another base branch during the inspection", async () => {
    const move = (w: World): void => w.host.editPr(w.pr, { baseBranch: "release" });
    await like(move, move);
  });
  await t.test("another pull request is based on the branch during the inspection", async () => {
    const stack = (w: World): void => void w.host.addPr({ baseBranch: w.pull().headBranch });
    await like(stack, stack);
  });
  await t.test("the branch becomes the default branch during the inspection", async () => {
    const share = (w: World): void => {
      w.host.addRepo(w.pr.repo.slug, { defaultBranch: w.pull().headBranch });
    };
    await like(share, share);
  });
  await t.test("a read that fails during the inspection", async () => {
    const fail = (w: World): void => w.host.fail("comments.list", "transient");
    const early = behind();
    early.sync.onMerged = () => fail(early);
    const late = behind();
    late.sync.duringInspect = () => fail(late);
    const first = await run(early).then(
      () => null,
      (error: unknown) => error,
    );
    const second = await run(late).then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(first instanceof HostError);
    assert.ok(second instanceof HostError);
    assert.equal(second.kind, first.kind);
    assert.equal(second.retryClass, "transient");
    assert.deepEqual(pushes(late), []);
  });
  await t.test("nothing withdrawn during the inspection", async () => {
    const w = behind();
    let reads = 0;
    w.sync.duringInspect = () => {
      reads = -w.host.callsTo("prs.get").length;
    };
    w.sync.duringPush = () => {
      reads += w.host.callsTo("prs.get").length;
    };
    const outcome = await run(w);
    assert.equal(outcome.reason, "branch-updated");
    assert.deepEqual(pushes(w), ["push:send"]);
    assert.equal(
      reads,
      3,
      "the leaving look reads the pull request once, not also on the earlier ask",
    );
  });
});

test("a job that died right after its push is finished by the next attempt, once", async (t) => {
  for (const [name, settle] of [
    ["the code host shows the new head", () => undefined],
    [
      "the code host still shows the old head, the remote does not",
      (w: World, from: string) => {
        w.host.pushHead(w.pr, from);
        w.sync.elsewhere = { movedTo: MERGED };
      },
    ],
  ] as const) {
    await t.test(name, async () => {
      const w = behind();
      const from = w.head();
      w.sync.pushOutcome = (): FixPushOutcome => {
        w.host.pushHead(w.pr, MERGED);
        return { kind: "unknown" };
      };
      await assert.rejects(run(w, from), TransientError);
      assert.deepEqual(await cleanUpdates(w), {});
      settle(w, from);

      const outcome = await run(w, from);
      assert.equal(outcome.reason, "branch-updated");
      assert.deepEqual(outcome.followUps?.[0]?.payload, { headSha: MERGED });
      assert.deepEqual(await cleanUpdates(w), { [MERGED]: 1 });
      assert.deepEqual(pushes(w), ["push:send"]);
    });
  }
});

test("the agents that wrote the old head are the authors of the updated one", async () => {
  const w = behind();
  const deps = agentStepDeps(w.deps);
  const { settings } = w.harness;
  assert.ok(settings !== null);
  const scope = {
    ...{ host: w.deps.forges.get(w.pr.repo.forgeId), repo: w.pr.repo, pr: w.pr, settings },
    ...{ epoch: w.harness.epoch, permissions: undefined, roles: new Map() },
  };
  const from = w.head();
  await recordAuthors(deps, scope, THREAD, from, ["alpha", "beta"], "c".repeat(40));
  await run(w);
  assert.equal(w.head(), MERGED);
  assert.deepEqual(await authorsOf(deps, THREAD, MERGED), ["alpha", "beta"]);
  assert.equal(await startOfOwnPush(w.effects, THREAD, MERGED), from);

  const byPerson = behind();
  const theirs = byPerson.head();
  await run(byPerson);
  // Hail pushed that merge as well, though no agent wrote anything in it.
  assert.equal(await startOfOwnPush(byPerson.effects, THREAD, MERGED), theirs);
  assert.deepEqual(await authorsOf(agentStepDeps(byPerson.deps), THREAD, MERGED), []);
});

test("a duplicate job pushes nothing twice and counts nothing twice", async () => {
  const w = behind();
  const from = w.head();
  await run(w, from);
  const again = await run(w, from);
  assert.deepEqual(again.followUps?.[0]?.payload, { headSha: MERGED });
  assert.deepEqual(pushes(w), ["push:send"]);
  assert.deepEqual(await cleanUpdates(w), { [MERGED]: 1 });
});

test("a base that moves on during the run is updated again from the new head, asked per tip", async () => {
  const w = behind();
  const next = "d".repeat(40);
  const second = "f".repeat(40);
  w.sync.onMerged = () => w.host.setBranch(w.pr.repo, w.pull().baseBranch, next);
  // What was merged is a correct merge of the tip it names: it is pushed, and the gate finds the drift.
  assert.equal((await run(w)).reason, "branch-updated");
  w.sync.merged = { kind: "merged", baseSha: next, head: second };
  const outcome = await run(w);
  assert.equal(outcome.reason, "branch-updated");
  assert.equal(w.head(), second);
  assert.deepEqual(
    w.governor.questions.map(({ baseSha }) => baseSha),
    [BASE, next],
  );
  assert.deepEqual(await cleanUpdates(w), { [MERGED]: 1, [second]: 1 });
});

test("never pushes to a branch others work from, asked again before the push", async () => {
  const protect = (w: World) => (): void => {
    const { settings } = w.harness;
    assert.ok(settings !== null);
    const namedBranches = { baseBranches: [], protectedBranches: [w.pull().headBranch] };
    w.harness.settings = { ...settings, namedBranches };
  };
  const listed = behind();
  protect(listed)();
  const release = behind({
    head: { branch: "main", sha: "c".repeat(40), cloneUrl: "https://git.example.test/w.git" },
  });
  release.host.editPr(release.pr, { baseBranch: "release" });
  for (const w of [listed, release]) {
    const outcome = await run(w);
    assert.equal(outcome.reason, "shared-branch");
    assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
    assert.deepEqual(w.sync.calls, []);
  }
  // The default branch is read anew before the push: when that fails, nothing is sent.
  const unknown = behind();
  unknown.sync.onMerged = () => unknown.host.fail("repo.defaultBranch", "transient");
  await assert.rejects(run(unknown));
  assert.deepEqual(pushes(unknown), []);
});

test("a push the code host refuses for good is one notice that says why, and is not tried again", async () => {
  for (const [because, reason] of [
    ["workflow-files", "workflow-push-refused"],
    ["branch-rules", "branch-rule-refused"],
    ["email-address", "email-push-refused"],
    ["secret-found", "secret-push-refused"],
  ] as const) {
    const w = behind();
    w.sync.pushOutcome = { kind: "remote-refused", because };
    const outcome = await run(w);
    assert.equal(outcome.reason, reason);
    assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
    assert.deepEqual(await cleanUpdates(w), {});
  }
});

test("a push refused because of the default branch is one notice that says so", async () => {
  for (const [rule, says] of [
    ["default-branch", "is the default branch of the repository now"],
    ["default-branch-unknown", "did not say which branch is the default one"],
  ] as const) {
    const w = behind();
    w.sync.pushOutcome = { kind: "refused", violations: [{ rule, action: "refuse" }] };
    const outcome = await run(w);
    assert.equal(outcome.reason, "update-refused");
    assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
    assert.ok(JSON.stringify(outcome).includes(says), rule);
  }
});

test("a push refused while the pull request is or may be queued waits and tells nobody yet", async () => {
  const refusedWhen = (
    then: (w: World) => void,
    because: "branch-rules" | "merge-queue",
  ): World => {
    const w = behind();
    w.sync.pushOutcome = () => {
      // Switched on meanwhile: with a queue on the base from the start there is no update.
      w.host.enableMergeQueue(w.pr.repo, w.pull().baseBranch);
      then(w);
      return { kind: "remote-refused", because };
    };
    return w;
  };
  const cases = [
    [refusedWhen((w) => w.host.setQueueState(w.pr, "queued"), "branch-rules"), "in-merge-queue"],
    [
      refusedWhen((w) => w.host.fail("mergeQueue.entry", "transient"), "branch-rules"),
      "merge-queue-unknown",
    ],
    [refusedWhen(() => undefined, "merge-queue"), "in-merge-queue"],
  ] as const;
  for (const [w, reason] of cases) {
    const outcome = await run(w);
    assert.equal(outcome.reason, reason);
    assert.deepEqual(followUpKinds(outcome), ["run.merge"]);
    assert.ok(outcome.followUps?.[0]?.availableAt);
  }
  assert.equal(
    (await run(refusedWhen(() => undefined, "branch-rules"))).reason,
    "branch-rule-refused",
  );
});

test("every refused push is one notice, and a moved head is none", async (t) => {
  const refused: FixPushOutcome = {
    kind: "refused",
    violations: [{ rule: "secret-literal", action: "refuse" }],
  };
  for (const outcome of [refused, { kind: "tampered" }] as const) {
    await t.test(outcome.kind, async () => {
      const w = behind();
      w.sync.pushOutcome = outcome;
      assert.deepEqual(followUpKinds(await run(w)), ["run.notice"]);
      assert.deepEqual(await cleanUpdates(w), {});
    });
  }
  await t.test("head-moved", async () => {
    const w = behind();
    w.sync.pushOutcome = { kind: "head-moved", remoteHead: "9".repeat(40) };
    const outcome = await run(w);
    assert.deepEqual(followUpKinds(outcome), ["run.internal-review"]);
    assert.deepEqual(outcome.followUps?.[0]?.payload, { headSha: "9".repeat(40) });
  });
});

test("shadow mode records the update, pushes nothing, and ends the thread at this head", async () => {
  const w = behind();
  const from = w.head();
  w.harness.mode = "shadow";
  const outcome = await run(w);
  assert.equal(outcome.reason, "update-shadowed");
  assert.deepEqual(followUpKinds(outcome), []);
  assert.deepEqual(pushes(w), ["push:dry-run"]);
  assert.equal(w.head(), from);
  assert.deepEqual(await cleanUpdates(w), {});
  const record = w.effects.all().find((row) => row.kind === UPDATE_PUSH_EFFECT);
  assert.deepEqual(record?.detail, { from, base: BASE, shadow: true });
  assert.ok(w.log.events.some((event) => event.name === "effect.would"));

  assert.equal((await run(w)).reason, "update-already-shadowed");
  await w.harness.threads.ensure(THREAD, w.pr.repo.slug, w.pr.number);
  await w.harness.threads.setHead(THREAD, from, null);
  await w.harness.optIns.open(THREAD, w.clock.now().toISOString());
  const routed = (await routeHandler(w.deps)(w.context("check_suite"))) as OutcomeWithFollowUps;
  assert.deepEqual(followUpKinds(routed), []);

  // What shadow mode recorded never stands for a real update.
  w.harness.mode = "live";
  assert.equal((await run(w)).reason, "branch-updated");
  assert.equal(w.head(), MERGED);
});

test("a write mode that changes before the push is a retry, not a push", async () => {
  const w = behind();
  w.sync.pushOutcome = { kind: "would-push", head: MERGED, files: 0 };
  await assert.rejects(run(w), TransientError);
  assert.deepEqual(await cleanUpdates(w), {});
});
