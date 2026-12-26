import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { universalGate } from "../../../src/pipeline/gate/evaluate.js";
import type { Scope } from "../../../src/pipeline/handlers/common.js";
import { readGateFacts } from "../../../src/pipeline/handlers/gateFacts.js";
import { SEAT_EFFECT, seated, seatTurns } from "../../../src/pipeline/handlers/externalSeat.js";
import { createCommentSummonedReviewer } from "../../../src/reviewers/commentSummoned.js";
import { createNativeReviewReviewer } from "../../../src/reviewers/nativeReview.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

const MINUTE = 60_000;
const heads = ["b", "c", "d", "e"].map((letter) => letter.repeat(40));

const ACCOUNTS = { first: "9001", second: "9002" } as const;
type Name = keyof typeof ACCOUNTS;

/** Two hosted reviewers that take turns, one commit each. */
function scene() {
  const names: readonly Name[] = ["first", "second"];
  const h = createStageHarness({ stages: { internal: "off", external: "required" } });
  const reviewers = names.map((id) =>
    createCommentSummonedReviewer({
      ...{ kind: "comment-summoned", id, declined: [] },
      actors: [{ id: ACCOUNTS[id], login: `${id}-bot[bot]`, bot: true }],
      summon: { comment: `/${id} review` },
      approved: { in: ["comment"], match: "looks good", commit: "commit ([0-9a-f]{7,40})" },
      changes: { unresolvedThreads: true, changesRequestedReviews: true, match: "found a problem" },
      policy: {
        ...{ maxSummonsPerHead: 1, silenceMinutes: 20, summonIdentity: "bot" },
        ...{ autoReviewsOnPush: false, allowTimeBoundApproval: false },
      },
    }),
  );
  h.setup = {
    chain: { mode: "all", reviewers: [...names] },
    reviewers: createReviewerRegistry(reviewers),
    waitMs: 120 * MINUTE,
    rotateEveryRounds: 1,
  };
  const pr = h.addOptedInPr();
  const target = { kind: "pr", ...pr.ref } as const;
  const head = (): string => h.host.peekPr(pr.ref).headSha;
  const scope = async (): Promise<Scope> => {
    const { settings } = h;
    assert.ok(settings !== null);
    const grant = await h.deps.mayAct(pr.ref.repo);
    assert.ok(grant.allowed);
    return {
      ...{ host: h.host, repo: pr.ref.repo, pr: pr.ref, settings, epoch: grant.epoch },
      ...{ permissions: undefined, roles: new Map() },
    };
  };
  return {
    h,
    key: h.threadKey(pr.ref),
    pr,
    head,
    scope,
    run: (): Promise<RunReport> => {
      h.clock.advance(MINUTE);
      return h.run(h.jobFor("run.external-review", pr.ref, { headSha: head() }));
    },
    says: (name: Name, text: string): void => {
      h.clock.advance(MINUTE);
      const author = { login: `${name}-bot[bot]`, id: ACCOUNTS[name], isBot: true };
      h.host.addComment(target, author, `${text}: commit ${head()}`);
    },
    /** Who was asked, in order. */
    asked: (): string[] =>
      h.host
        .peekComments(target)
        .flatMap((comment) => /^\/(\w+) review/u.exec(comment.body)?.[1] ?? []),
  };
}

describe("external reviewers that take turns", () => {
  it("one reviewer is asked per commit, and the next commit goes to the next one", async () => {
    const s = scene();
    await s.run();
    assert.deepEqual(s.asked(), ["first"]);
    s.says("first", "found a problem");
    assert.equal((await s.run()).job.outcome?.reason, "external-changes");
    for (const next of heads.slice(0, 2)) {
      s.h.host.pushHead(s.pr.ref, next);
      await s.run();
      s.says(next === heads[0] ? "second" : "first", "found a problem");
      await s.run();
    }
    assert.deepEqual(s.asked(), ["first", "second", "first"]);
  });

  it("only the reviewer that was asked about a commit can approve it, whoever's turn is next", async () => {
    const s = scene();
    await s.run();
    s.says("second", "looks good");
    assert.equal((await s.run()).job.outcome?.reason, "external-waiting");
    assert.deepEqual(await s.h.verdicts.history(s.key), []);
    s.says("first", "looks good");
    assert.equal((await s.run()).job.outcome?.reason, "external-approved");
    // A later reading of the same commit, after its own verdict, still names the same reviewer.
    assert.equal((await s.run()).job.outcome?.reason, "external-approved");
    assert.deepEqual(s.asked(), ["first"]);
  });

  it("the merge gate reads the same reviewer and claims no turn itself", async () => {
    const s = scene();
    const { jobId } = await s.h.store.enqueue(s.h.jobFor("run.merge", s.pr.ref));
    const job = await s.h.store.get(jobId);
    assert.ok(job !== null);
    const { signal } = new AbortController();
    const facts = async () => readGateFacts(s.h.stage, { job, signal }, await s.scope());
    await facts();
    assert.equal(await s.h.effects.get(s.key, SEAT_EFFECT, s.head()), null);
    await s.run();
    s.says("second", "looks good");
    const early = (await facts()).snapshot.externalVerdict;
    assert.equal(early.ok && early.value?.kind, "waiting");
    s.says("first", "looks good");
    const later = (await facts()).snapshot.externalVerdict;
    assert.equal(later.ok && later.value?.kind, "approved");
  });

  it("a listed person who requests changes out of turn keeps the gate closed", async () => {
    const s = scene();
    const carol = { login: "carol", id: "9003", isBot: false };
    s.h.permissions.setPermission(carol.id, "write");
    assert.ok(s.h.setup !== null);
    const first = s.h.setup.reviewers.get("first");
    assert.ok(first !== undefined);
    const person = createNativeReviewReviewer({
      ...{ kind: "native-review", id: "person", users: [{ id: carol.id, login: carol.login }] },
      policy: {
        ...{ maxSummonsPerHead: 1, silenceMinutes: 0, summonIdentity: "bot" },
        ...{ autoReviewsOnPush: false, allowTimeBoundApproval: false },
      },
    });
    s.h.setup = {
      ...s.h.setup,
      chain: { mode: "all", reviewers: ["first", "person"] },
      reviewers: createReviewerRegistry([first, person]),
    };
    await s.run();
    s.says("first", "looks good");
    assert.equal((await s.run()).job.outcome?.reason, "external-approved");
    const { jobId } = await s.h.store.enqueue(s.h.jobFor("run.merge", s.pr.ref));
    const job = await s.h.store.get(jobId);
    assert.ok(job !== null);
    const { signal } = new AbortController();
    const blockers = async (): Promise<string[]> => {
      const { snapshot, inputs } = await readGateFacts(s.h.stage, { job, signal }, await s.scope());
      const { externalVerdict: external } = snapshot;
      assert.equal(external.ok && external.value?.kind, "approved", "it is not the person's turn");
      const result = universalGate(inputs)(snapshot);
      return result.kind === "pass" ? [] : result.blockers.map(({ reason }) => reason);
    };
    const before = await blockers();
    s.h.host.addReview(s.pr.ref, { author: carol, state: "changes_requested" });
    const requested = await blockers();
    assert.deepEqual(
      requested.filter((reason) => !before.includes(reason)),
      ["changes-requested"],
    );
  });

  it("a reviewer that does not answer stops the thread; the turn stays its own", async () => {
    const s = scene();
    await s.run();
    s.h.clock.advance(30 * MINUTE);
    assert.equal((await s.run()).job.outcome?.reason, "external-stalled");
    assert.deepEqual(await s.h.verdicts.history(s.key), []);
    s.h.host.pushHead(s.pr.ref, heads[0] ?? "");
    await s.run();
    assert.deepEqual(s.asked(), ["first", "first"]);
  });

  it("a commit whose reviewer was removed from the configuration goes to one that is there", async () => {
    const s = scene();
    await s.run();
    assert.ok(s.h.setup !== null);
    s.h.setup = {
      ...s.h.setup,
      chain: { mode: "all", reviewers: ["second", "third"] },
    };
    await s.run();
    assert.deepEqual(s.asked(), ["first", "second"]);
  });
});

describe("seatTurns", () => {
  const row = (source: string, headSha: string, more: object = {}) => ({
    ...{ threadKey: "t", source, headSha, verdict: "changes" as const, cycle: 1, detail: {} },
    ...{ recordedAt: new Date(0), ...more },
  });

  it("counts one turn per reviewed commit, and neither other sources nor this head", () => {
    const history = [
      row("internal", "h1"),
      row("a", "h1"),
      row("a", "h1"),
      row("b", "h2"),
      row("a", "h3", { carriedFrom: "h1" }),
      row("a", "h4"),
    ];
    assert.deepEqual(seatTurns(history, ["a", "b"], "h4"), ["a", "b"]);
  });
});

describe("seated", () => {
  it("leaves a chain that does not rotate, or has one reviewer, as it is", async () => {
    const s = scene();
    const { setup } = s.h;
    assert.ok(setup !== null);
    const at = { threadKey: s.key, head: s.head(), claim: true };
    const scope = await s.scope();
    const still = { ...setup, rotateEveryRounds: 0 };
    assert.equal(await seated(s.h.stage, scope, still, at), still);
    const one = { ...setup, chain: { mode: "all" as const, reviewers: ["first"] } };
    assert.equal(await seated(s.h.stage, scope, one, at), one);
  });
});
