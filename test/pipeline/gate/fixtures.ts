import type { GateContext, GateInputs } from "../../../src/pipeline/gate/index.js";
import { DEFAULT_GATE_CONFIG, NO_HOST_RULES } from "../../../src/pipeline/gate/index.js";
import { readable } from "../../../src/pipeline/types.js";
import type { PrSnapshot } from "../../../src/pipeline/types.js";

/** Invented commit ids. */
export const HEAD = "a".repeat(40);
export const OTHER = "b".repeat(40);

const ref = { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 };

/** A snapshot on which every universal predicate passes. */
export function passingSnapshot(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    ref,
    threadKey: "octo-org/widgets#7",
    takenAt: new Date(0),
    pr: readable({
      ref,
      hostId: "PR_7",
      state: "open",
      draft: false,
      title: "Add a widget cache",
      body: "",
      author: { login: "alice" },
      headBranch: "feature/cache",
      headSha: HEAD,
      headIsFork: false,
      baseBranch: "main",
      labels: ["bot"],
      requestedReviewers: [],
      updatedAt: "2026-01-01T00:00:00Z",
      url: "https://forge.example/octo-org/widgets/pull/7",
    }),
    labels: readable(["bot"]),
    consent: readable({ granted: true, authorTrusted: true }),
    bodyTrust: readable({
      trusted: true,
      lastEditor: "alice",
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
    activity: readable({
      head: HEAD,
      comments: [],
      reviews: [],
      threads: [],
      checks: [],
      requestedReviewers: [],
    }),
    internalVerdict: readable({
      threadKey: "octo-org/widgets#7",
      headSha: HEAD,
      source: "internal",
      verdict: "pass",
      cycle: 1,
      recordedAt: new Date(0),
      detail: {},
    }),
    externalVerdict: readable(null),
    budgets: readable([]),
    ...over,
  };
}

/** Invented account ids: the bot's own, and a trusted maintainer's. */
export const BOT_ID = "9001";
export const ALICE_ID = "1001";

/** Inputs from the other modules on which every universal predicate passes. */
export function passingInputs(over: Partial<GateInputs> = {}): GateInputs {
  return {
    checks: { head: HEAD, verdict: "green", hostRules: NO_HOST_RULES },
    secrets: { head: HEAD, outcome: "clean" },
    vulnerabilities: { head: HEAD, outcome: "clean" },
    budget: { stopped: false },
    base: readable({ branch: "main", mergesInto: true, stackedOn: null }),
    pendingInstruction: readable(false),
    newComments: readable(false),
    waitingSince: null,
    replyAuthors: { botId: BOT_ID, trustedIds: [ALICE_ID] },
    ...over,
  };
}

/** A gate context with default settings. */
export function context(
  inputs: Partial<GateInputs> = {},
  config: Partial<GateContext["config"]> = {},
): GateContext {
  return { config: { ...DEFAULT_GATE_CONFIG, ...config }, inputs: passingInputs(inputs) };
}
