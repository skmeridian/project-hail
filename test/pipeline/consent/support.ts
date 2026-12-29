import type { Actor, Comment, ConsentGrant, ForgeCapabilities } from "../../../src/forge/types.js";
import type { PrRef, PullRequest } from "../../../src/forge/types.js";
import type { ConsentContext } from "../../../src/pipeline/consent/index.js";

export const BOT = "hail-bot[bot]";
export const ref: PrRef = { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 };
export const THREAD = "octo-org/widgets#7";

/** Invented stable account ids. A login not listed here has no id. */
export const BUILDER = "builder-bot[bot]";
export const OTHER_BOT = "helper-bot[bot]";

export const IDS: Readonly<Record<string, string>> = {
  alice: "1001",
  bob: "1003",
  mallory: "1666",
  [BOT]: "4100",
  [BUILDER]: "9001",
  [OTHER_BOT]: "9002",
};

/** The actor the forge would report for an invented login. */
export function actor(login: string): Actor {
  const id = IDS[login];
  return id === undefined ? { login } : { login, id };
}

/** alice and bob are trusted, by account id; everyone else is not. The bot is account 4100. */
export const ctx: ConsentContext = {
  isTrustedAuthor: (who) => who.id === "1001" || who.id === "1003",
  selfAccountIds: ["4100"],
};

/** A label grant by `login`, with that login's invented account id unless another is given. */
export function grantBy(login: string, id = IDS[login] ?? ""): ConsentGrant {
  return { actor: { login, id }, at: "2026-01-01T00:00:00Z" };
}

export function pull(patch: Partial<PullRequest> = {}): PullRequest {
  return {
    ref,
    hostId: "opaque-7",
    state: "open",
    draft: false,
    title: "Add a widget",
    body: "",
    author: actor("alice"),
    headBranch: "feature/widget",
    headSha: "a".repeat(40),
    headIsFork: false,
    baseBranch: "main",
    labels: [],
    requestedReviewers: [],
    updatedAt: "2026-01-01T00:00:00Z",
    url: "https://forge.example/octo-org/widgets/pulls/7",
    ...patch,
  };
}

let nextComment = 0;
export function comment(login: string, body: string): Comment {
  nextComment += 1;
  const minute = String(nextComment % 60).padStart(2, "0");
  return {
    id: `c${String(nextComment)}`,
    author: actor(login),
    body,
    createdAt: `2026-01-01T00:${minute}:00Z`,
    edited: false,
  };
}

export function capabilities(patch: Partial<ForgeCapabilities> = {}): ForgeCapabilities {
  return {
    labels: true,
    hiddenMarkers: true,
    threadResolve: true,
    drafts: "native",
    mergeHeadGuard: "native",
    mergeQueue: true,
    checks: true,
    requiredChecks: true,
    approvals: "commit-bound",
    webhookAuth: "hmac-sha256",
    editHistory: true,
    reviewerRequest: true,
    branchSync: true,
    issueSource: true,
    issueParts: true,
    ...patch,
  };
}
