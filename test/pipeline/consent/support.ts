import type { Comment, ConsentGrant, ForgeCapabilities } from "../../../src/forge/types.js";
import type { PrRef, PullRequest } from "../../../src/forge/types.js";
import type { ConsentContext } from "../../../src/pipeline/consent/index.js";

export const BOT = "hail-bot[bot]";
export const ref: PrRef = { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 };
export const THREAD = "octo-org/widgets#7";

/** alice and bob are trusted; everyone else is not. */
export const ctx: ConsentContext = {
  isTrustedAuthor: (login) => login === "alice" || login === "bob",
  isSelf: (login) => login === BOT,
};

/** A label grant by `login`; the invented account id is derived from the login. */
export function grantBy(login: string, id = `id:${login}`): ConsentGrant {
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
    author: { login: "alice" },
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
    author: { login },
    body,
    createdAt: `2026-01-01T00:${minute}:00Z`,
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
    approvals: "commit-bound",
    webhookAuth: "hmac-sha256",
    editHistory: true,
    reviewerRequest: true,
    branchSync: true,
    ...patch,
  };
}
