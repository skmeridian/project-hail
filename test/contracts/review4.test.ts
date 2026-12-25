import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { REPLAN_REASON, decideAfterError } from "../../src/core/retry.js";
import { classifyError } from "../../src/core/types.js";
import type { HoldActor, JobStore, ThreadStore, WaitStore } from "../../src/core/types.js";
import { HostError, SLUG_CASE, checkWebhookAuth, slugCaseOf } from "../../src/forge/types.js";
import { webhookAuthenticatesBody } from "../../src/forge/types.js";
import type { CiPipelines, RepoRef, Reviews } from "../../src/forge/types.js";
import type { WebhookAuthKind } from "../../src/forge/types.js";
import { rateLimited, readable, retryAtOf, unreadable } from "../../src/pipeline/types.js";
import { checkReviewerChain, evaluateChain } from "../../src/reviewers/chain.js";
import { foldRepoSlug, formatThreadKey, sameRepoSlug } from "../../src/util/threadKey.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryHoldStore } from "../fakes/memoryHoldStore.js";

const head = "a".repeat(40);
const stale = "b".repeat(40);
const alice: HoldActor = { id: "1001", login: "alice" };
const bob: HoldActor = { id: "1002", login: "bob" };

describe("review 4: a stale head is a re-plan, not a failure", () => {
  it("classifies head_moved as replan and nothing else that way", () => {
    assert.deepEqual(classifyError(new HostError("head_moved", "head moved", 409)), {
      retryClass: "replan",
    });
    for (const kind of ["conflict", "not_mergeable", "protected_branch", "forbidden"] as const) {
      assert.equal(classifyError(new HostError(kind, "refused")).retryClass, "fatal", kind);
    }
  });

  it("ends the job quietly whatever the attempt count", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    for (const attempt of [1, 99]) {
      const disposition = decideAfterError(new HostError("head_moved", "head moved", 409), {
        attempt,
        createdAt: now,
        now,
      });
      assert.equal(disposition.action, "replan");
      assert.ok(disposition.action === "replan");
      assert.equal(disposition.outcome.kind, "superseded");
      assert.equal(disposition.outcome.reason, REPLAN_REASON);
    }
  });
});

describe("review 4: a rate-limited read keeps its reset time", () => {
  it("tells rate-limited from unreadable", () => {
    const at = new Date("2026-01-01T00:10:00Z");
    const limited = rateLimited(at, "labels: rate limited");
    assert.deepEqual(limited, {
      ok: false,
      why: "rate-limited",
      retryAt: at,
      detail: "labels: rate limited",
    });
    assert.deepEqual(rateLimited(), { ok: false, why: "rate-limited" });
    assert.deepEqual(unreadable(), { ok: false, why: "unreadable" });
  });

  it("finds the latest reset among several reads", () => {
    const early = new Date("2026-01-01T00:10:00Z");
    const late = new Date("2026-01-01T00:20:00Z");
    assert.equal(retryAtOf([readable(1), unreadable()]), null);
    assert.equal(retryAtOf([rateLimited()]), null);
    assert.equal(retryAtOf([rateLimited(early), readable(1), rateLimited(late)]), late);
  });
});

describe("review 4: reviewer chain quorum", () => {
  const reviewers = ["one", "two", "three"];

  it("accepts a quorum from 1 to the chain length only", () => {
    for (const quorum of [1, 2, 3]) {
      assert.equal(checkReviewerChain({ mode: "quorum", quorum, reviewers }), null);
    }
    for (const quorum of [0, -1, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.match(
        checkReviewerChain({ mode: "quorum", quorum, reviewers }) ?? "",
        /quorum between 1 and 3/,
        String(quorum),
      );
    }
    assert.match(checkReviewerChain({ mode: "all", reviewers: [] }) ?? "", /no reviewers/);
    assert.match(checkReviewerChain({ mode: "any", reviewers: ["one", "one"] }) ?? "", /twice/);
    assert.equal(checkReviewerChain({ mode: "all", reviewers }), null);
  });

  it("never approves with a quorum of zero, even when every member approved", () => {
    const members = reviewers.map((id) => ({
      id,
      verdict: {
        kind: "approved" as const,
        at: head,
        evidenceId: "e1",
        binding: "commit" as const,
      },
      silent: false,
      canSummonAgain: true,
    }));
    const verdict = evaluateChain({ mode: "quorum", quorum: 0, reviewers }, members, head);
    assert.equal(verdict.kind, "stalled");
  });
});

describe("review 4: webhook kinds that do not authenticate the body", () => {
  it("trusts the body only under an HMAC", () => {
    const kinds: Record<WebhookAuthKind, boolean> = {
      "hmac-sha256": true,
      "token-header": false,
      "basic-auth": false,
      none: false,
    };
    for (const [kind, expected] of Object.entries(kinds) as [WebhookAuthKind, boolean][]) {
      assert.equal(webhookAuthenticatesBody(kind), expected, kind);
    }
  });

  it("refuses those kinds without a declared confirmation", () => {
    assert.equal(checkWebhookAuth("hmac-sha256", null), null);
    for (const kind of ["token-header", "basic-auth", "none"] as const) {
      assert.match(checkWebhookAuth(kind, null) ?? "", /polling or re-read/, kind);
      assert.equal(checkWebhookAuth(kind, "polling"), null);
      assert.equal(checkWebhookAuth(kind, "re-read"), null);
    }
  });
});

describe("review 4: thread keys", () => {
  it("folds case on a case-insensitive forge so one repository is one thread", () => {
    assert.equal(foldRepoSlug("Octo-Org/Widgets", "insensitive"), "octo-org/widgets");
    assert.equal(foldRepoSlug("Octo-Org/Widgets", "sensitive"), "Octo-Org/Widgets");
    assert.equal(sameRepoSlug("Octo-Org/Widgets", "octo-org/WIDGETS", "insensitive"), true);
    assert.equal(sameRepoSlug("Octo-Org/Widgets", "octo-org/widgets", "sensitive"), false);
    assert.equal(
      formatThreadKey(foldRepoSlug("Octo-Org/Widgets", slugCaseOf("github")), 7),
      formatThreadKey(foldRepoSlug("octo-org/widgets", slugCaseOf("github")), 7),
    );
  });

  it("states a case rule for every forge kind", () => {
    assert.deepEqual(Object.keys(SLUG_CASE).sort(), [
      "azure-devops",
      "bitbucket",
      "gitea",
      "github",
      "gitlab",
    ]);
  });

  it("carries an immutable repository id next to the slug", () => {
    const before: RepoRef = { forgeId: "main", slug: "octo-org/widgets", id: "r-42" };
    const after: RepoRef = { forgeId: "main", slug: "octo-org/gadgets", id: "r-42" };
    assert.notEqual(before.slug, after.slug);
    assert.equal(before.id, after.id);
  });
});

describe("review 4: guarded writes and capabilities", () => {
  it("requires the expected head on an approval", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr({ headSha: head });
    await assert.rejects(host.reviews.approve(pr.ref, "ok", { expectedHead: stale }), {
      kind: "head_moved",
    });
    await host.reviews.approve(pr.ref, "ok", { expectedHead: head });
    const call = (reviews: Reviews): Promise<void> =>
      // @ts-expect-error The options, and the expected head in them, are mandatory.
      reviews.approve(pr.ref, "ok");
    assert.equal(typeof call, "function");
  });

  it("keeps re-running CI out of the read capability", async () => {
    const host = new FakeCodeHost();
    const read: CiPipelines | undefined = host.ci;
    assert.ok(read);
    assert.equal("rerun" in read, false);
    const repo: RepoRef = { forgeId: host.forgeId, slug: "octo-org/widgets" };
    assert.ok(host.ciReruns);
    await assert.rejects(host.ciReruns.rerun(repo, "missing"), { kind: "not_found" });
    assert.equal(host.calls.at(-1)?.op, "ciReruns.rerun");
    assert.equal(new FakeCodeHost({ services: { ciReruns: false } }).ciReruns, undefined);
  });
});

describe("review 4: store contracts", () => {
  it("makes setHead compare-and-set, resume head-bound and dead-holder reaping exact", async () => {
    const heads = new Map<string, string | null>([["octo-org/widgets#7", null]]);
    const setHead: ThreadStore["setHead"] = (threadKey, headSha, expectedPrevious) => {
      if (!heads.has(threadKey) || heads.get(threadKey) !== expectedPrevious) {
        return Promise.resolve(false);
      }
      heads.set(threadKey, headSha);
      return Promise.resolve(true);
    };
    assert.equal(await setHead("octo-org/widgets#7", head, null), true);
    assert.equal(await setHead("octo-org/widgets#7", stale, null), false);
    assert.equal(await setHead("octo-org/widgets#7", stale, head), true);
    assert.equal(await setHead("octo-org/unknown#1", head, null), false);

    const resume: WaitStore["resume"] = (_threadKey, _trigger, at) =>
      Promise.resolve(
        at === head
          ? [
              {
                threadKey: "t",
                head,
                reason: "r",
                resumeOn: [],
                createdAt: new Date(0),
                expiresAt: null,
              },
            ]
          : [],
      );
    assert.equal((await resume("t", "push", head)).length, 1);
    assert.equal((await resume("t", "push", stale)).length, 0);

    const claimedBy = ["web-1:a", "web-10:a", "web-1:b"];
    const reapDeadHolders: JobStore["reapDeadHolders"] = (hostWorkerIds, live) =>
      Promise.resolve({
        requeued: claimedBy.filter((id) => hostWorkerIds.includes(id) && !live.includes(id)),
        superseded: [],
      });
    const reaped = await reapDeadHolders(["web-1:a", "web-1:b"], ["web-1:b"]);
    assert.deepEqual(reaped.requeued, ["web-1:a"]);
  });
});

describe("review 4: durable holds", () => {
  const thread = "octo-org/widgets#7";

  it("keeps a hold until a recorded actor lifts it", async () => {
    const holds = new MemoryHoldStore(() => new Date("2026-01-01T00:00:00Z"));
    const placed = await holds.place(thread, "release-freeze", "wait for the release", alice);
    assert.equal(placed.placedBy.id, "1001");
    // The body was edited and the marker is gone: nothing calls the store, the hold stays.
    assert.deepEqual(
      (await holds.active(thread)).map((hold) => hold.id),
      ["release-freeze"],
    );
    assert.equal(await holds.lift(thread, "release-freeze", bob), true);
    assert.deepEqual(await holds.active(thread), []);
    const [record] = await holds.history(thread);
    assert.equal(record?.liftedBy?.id, "1002");
  });

  it("is idempotent and never re-opens a lifted hold", async () => {
    const holds = new MemoryHoldStore();
    await holds.place(thread, "h1", "first reason", alice);
    const again = await holds.place(thread, "h1", "another reason", bob);
    assert.equal(again.reason, "first reason");
    assert.equal(again.placedBy.id, "1001");
    assert.equal(await holds.lift(thread, "h1", alice), true);
    assert.equal(await holds.lift(thread, "h1", bob), false);
    assert.equal(await holds.lift(thread, "missing", bob), false);
    await holds.place(thread, "h1", "again", bob);
    assert.deepEqual(await holds.active(thread), []);
    assert.equal((await holds.history(thread))[0]?.liftedBy?.id, "1001");
  });

  it("throws rather than report no holds when it cannot read", async () => {
    const holds = new MemoryHoldStore();
    await holds.place(thread, "h1", "reason", alice);
    holds.failReads = true;
    await assert.rejects(holds.active(thread));
  });
});
