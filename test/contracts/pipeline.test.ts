import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RESULT_BEGIN, RESULT_END, readable, unreadable } from "../../src/pipeline/types.js";
import type {
  AiDecision,
  Blocker,
  FixResult,
  GatePredicate,
  GateResult,
} from "../../src/pipeline/types.js";
import type {
  Notice,
  ParsedResult,
  PrSnapshot,
  ResolveResult,
  ReviewResult,
} from "../../src/pipeline/types.js";
import type {
  ChainVerdict,
  ExternalReviewer,
  PrActivity,
  ReviewerChain,
} from "../../src/reviewers/types.js";
import type { ReviewerRegistry } from "../../src/reviewers/types.js";
import type { CreateWebhookHandler, WebhookRequest } from "../../src/webhook/types.js";
import { deliveryOf, jobOf } from "../../src/forge/types.js";
import type { NormalisedEvent } from "../../src/forge/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryProcessedEventStore } from "../fakes/processedEventStore.js";

const head = "a".repeat(40);
const ref = { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 };
const activity: PrActivity = {
  head,
  comments: [],
  reviews: [],
  threads: [],
  checks: [],
  requestedReviewers: [],
};

function snapshot(consentReadable: boolean): PrSnapshot {
  return {
    ref,
    threadKey: "octo-org/widgets#7",
    takenAt: new Date(0),
    pr: unreadable(),
    labels: readable(["bot"]),
    consent: consentReadable
      ? readable({ granted: true, authorTrusted: true })
      : unreadable("rate-limited"),
    bodyTrust: readable({
      trusted: false,
      lastEditor: null,
      specLines: [],
      holds: [],
      requiredEvidence: [],
    }),
    approval: readable({ state: "none", approvers: [] }),
    changeRequests: readable({
      ...{ standing: [], uncounted: [], clearTag: "bot:clear-review", fixTag: "bot:fix" },
      startsFixer: false,
    }),
    approverRoles: readable([]),
    mergeability: readable({ conflicts: "none" }),
    checks: readable([]),
    threads: readable([]),
    activity: readable(activity),
    internalVerdict: readable(null),
    externalVerdict: readable(null),
    budgets: readable([]),
  };
}

const consent: GatePredicate<{ required: boolean }> = {
  id: "consent",
  inputs: ["consent"],
  onUnreadable: "refuse",
  onFail: "skip",
  recheckAtMerge: true,
  check: (s, config) => {
    if (!s.consent.ok) throw new Error("check must not run on an unreadable input");
    if (!config.required || (s.consent.value.granted && s.consent.value.authorTrusted))
      return "pass";
    return {
      predicate: "consent",
      reason: "no-consent",
      message: "The pull request is not opted in.",
      stop: "skip",
    };
  },
};

/** The smallest evaluator that honours the contract: unreadable inputs never reach `check`. */
function evaluate(s: PrSnapshot): GateResult {
  const blocked = consent.inputs.some((field) => !s[field].ok);
  if (blocked && consent.onUnreadable !== "pass") {
    const blocker: Blocker = {
      predicate: consent.id,
      reason: "unreadable",
      message: "Consent could not be read.",
      stop: consent.onUnreadable,
    };
    return { kind: "blocked", blockers: [blocker] };
  }
  const result = consent.check(s, { required: true });
  return result === "pass" ? { kind: "pass", head } : { kind: "blocked", blockers: [result] };
}

describe("pipeline contracts", () => {
  it("forces a predicate to say what an unreadable input means", () => {
    assert.deepEqual(evaluate(snapshot(true)), { kind: "pass", head });
    const closed = evaluate(snapshot(false));
    assert.equal(closed.kind, "blocked");
    assert.equal(closed.kind === "blocked" ? closed.blockers[0]?.stop : null, "refuse");
    assert.deepEqual(unreadable("unreadable", "timeout"), {
      ok: false,
      why: "unreadable",
      detail: "timeout",
    });
  });

  it("types role results, parse failures, notices and AI skips", () => {
    assert.notEqual(RESULT_BEGIN, RESULT_END);
    const review: ReviewResult = {
      verdict: "changes",
      head,
      summary: "One problem.",
      findings: [
        {
          id: "F1",
          severity: "MAJOR",
          title: "Off by one",
          body: "The loop stops early.",
          line: 3,
        },
      ],
    };
    const fix: FixResult = {
      summary: "Fixed the loop.",
      commits: ["b".repeat(40)],
      dispositions: [
        { finding: "F1", kind: "fixed", sha: "b".repeat(40), test: "test/loop.test.ts" },
        {
          finding: "F2",
          kind: "declined",
          reason: "Out of scope.",
          specRef: "Spec: keep the API stable",
        },
        { finding: "F3", kind: "deferred", note: "Follow-up." },
      ],
      evidence: [{ command: "pnpm test", outcome: "passed" }],
      threadReplies: [{ threadId: "t1", body: "Fixed.", resolves: true }],
    };
    const resolve: ResolveResult = {
      resolved: false,
      summary: "Could not merge.",
      files: [],
      choices: [],
      reason: "ambiguous",
    };
    const parsed: ParsedResult<ReviewResult>[] = [
      { ok: true, value: review },
      { ok: false, why: "missing", detail: "no result block" },
    ];
    const notice: Notice = {
      kind: "budget-exhausted",
      threadKey: "octo-org/widgets#7",
      head,
      reason: "per-pr-tokens",
      what: "Work on this pull request stopped.",
      why: "The token budget for this pull request is used up.",
      actions: ["Raise the budget, or continue by hand."],
    };
    const skip: AiDecision = { run: false, reason: "already-reviewed-at-head" };
    assert.equal(fix.dispositions.length, 3);
    assert.equal(resolve.resolved, false);
    assert.equal(parsed.filter((entry) => entry.ok).length, 1);
    assert.equal(notice.actions.length, 1);
    assert.equal(skip.run, false);
  });
});

describe("reviewer contracts", () => {
  it("can be satisfied by a minimal reviewer, chain and registry", async () => {
    const reviewer: ExternalReviewer = {
      id: "second-opinion",
      policy: {
        maxSummonsPerHead: 3,
        silenceMinutes: 20,
        summonIdentity: "bot",
        autoReviewsOnPush: false,
        allowTimeBoundApproval: false,
      },
      isMine: (actor) => actor.login.toLowerCase() === "review-bot",
      summon: async (context) => {
        await context.postComment("please review");
        return { head: context.head, attempt: context.attempt, at: context.now.toISOString() };
      },
      verdictAt: (seen, at) =>
        seen.head === at && seen.reviews.length > 0 ? { kind: "pending" } : { kind: "none" },
      isSilent: (_seen, receipt, now) => now.getTime() - Date.parse(receipt.at) > 20 * 60_000,
    };
    const posted: string[] = [];
    const receipt = await reviewer.summon({
      pr: ref,
      head,
      attempt: 1,
      now: new Date(0),
      markerNamespace: "hail",
      listOwnComments: () => Promise.resolve([]),
      postComment: (body) => Promise.resolve({ id: String(posted.push(body)) }),
      summonRecord: {
        read: () => Promise.resolve(null),
        begin: () => Promise.resolve(),
        noteAbsent: () => Promise.resolve(),
        confirm: () => Promise.resolve(),
      },
      requestReview: () => Promise.resolve(),
    });
    const chains: ReviewerChain[] = [
      { mode: "all", reviewers: [reviewer.id] },
      { mode: "quorum", quorum: 1, reviewers: [reviewer.id] },
    ];
    const verdict: ChainVerdict = { kind: "waiting", on: [reviewer.id] };
    const registry: ReviewerRegistry = {
      get: (id) => (id === reviewer.id ? reviewer : undefined),
      ids: () => [reviewer.id],
    };
    assert.deepEqual(posted, ["please review"]);
    assert.deepEqual(reviewer.verdictAt(activity, head, receipt), { kind: "none" });
    assert.equal(reviewer.isSilent(activity, receipt, new Date(21 * 60_000)), true);
    assert.equal(chains.length, 2);
    assert.equal(verdict.kind, "waiting");
    assert.equal(registry.get("other"), undefined);
  });
});

describe("webhook contracts", () => {
  it("lets a framework-free handler be built that never parses unverified bytes", async () => {
    const event: NormalisedEvent = {
      deliveryId: "d-2",
      event: "push",
      action: null,
      kind: "push",
      repo: ref.repo,
      threadKey: null,
      concurrencyKey: "octo-org/widgets",
      dedupeKey: "octo-org/widgets:push:refs/heads/main",
      payload: { ref: "refs/heads/main", sha: head },
    };
    let parsed = 0;
    const create: CreateWebhookHandler = (deps) => async (request) => {
      const source = deps.sourceFor(request.path.split("/").at(-1) ?? "");
      if (source === undefined) return { status: 404, headers: {}, body: "" };
      if (request.rawBody.byteLength > deps.maxBodyBytes)
        return { status: 413, headers: {}, body: "" };
      if (!source.verify(request.rawBody, request.headers))
        return { status: 401, headers: {}, body: "" };
      const found = source.parse(request.rawBody, request.headers);
      if (found === null) return { status: 200, headers: {}, body: "" };
      const result = await deps.store.ingest(deliveryOf(found), [jobOf(found)]);
      deps.log.event("webhook.received", {
        delivery: result.deliveryId,
        duplicate: result.duplicate,
      });
      return { status: result.duplicate ? 200 : 202, headers: {}, body: "" };
    };
    const log = new MemoryLogger();
    const handle = create({
      serves: () => true,
      sourceFor: (forgeId) =>
        forgeId === "main"
          ? {
              verify: (_body, headers) => headers["x-example-token"] === "invented",
              parse: () => {
                parsed += 1;
                return event;
              },
            }
          : undefined,
      store: {
        ingest: (delivery) =>
          Promise.resolve({ duplicate: false, deliveryId: delivery.deliveryId, jobs: [] }),
      },
      processedEvents: new MemoryProcessedEventStore(),
      log,
      clock: new FakeClock(),
      maxBodyBytes: 1024,
    });
    const base: WebhookRequest = {
      method: "POST",
      path: "/webhook/main",
      headers: {},
      rawBody: new Uint8Array(2),
    };
    assert.equal((await handle(base)).status, 401);
    assert.equal(parsed, 0);
    assert.equal(
      (await handle({ ...base, headers: { "x-example-token": "invented" } })).status,
      202,
    );
    assert.equal(parsed, 1);
    assert.equal((await handle({ ...base, path: "/webhook/other" })).status, 404);
    assert.deepEqual(log.names(), ["webhook.received"]);
  });
});
