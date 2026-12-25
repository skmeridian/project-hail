import type { Actor, Comment, ForgeIdentity, Review, ReviewThread } from "../../src/forge/types.js";
import type { ReviewerAccount } from "../../src/reviewers/shared.js";
import type {
  PrActivity,
  ReviewerPolicy,
  SummonContext,
  SummonReceipt,
} from "../../src/reviewers/types.js";

/** Invented commits. */
export const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
export const OLD = "0f9e8d7c6b5a41302f1e0d9c8b7a69584736251f";

/** Minutes after an invented epoch, as ISO text. */
export function at(minutes: number): string {
  return new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + minutes * 60_000).toISOString();
}

/** Invented accounts: login to stable id and account kind. A login not listed here has no id. */
const KNOWN: Readonly<Record<string, { id: string; isBot: boolean }>> = {
  "review-helper[bot]": { id: "9001", isBot: true },
  "hail-bot[bot]": { id: "9000", isBot: true },
  alice: { id: "101", isBot: false },
  bob: { id: "102", isBot: false },
  carol: { id: "103", isBot: false },
  mallory: { id: "666", isBot: false },
};

/** The actor the forge would report for an invented login. */
export function actor(login: string): Actor {
  const known = KNOWN[login];
  return known === undefined ? { login } : { login, id: known.id, isBot: known.isBot };
}

/** The configuration entry for an invented login. */
export function account(login: string): ReviewerAccount {
  const known = KNOWN[login];
  if (known === undefined) throw new Error(`no invented account "${login}"`);
  return { id: known.id, login, bot: known.isBot };
}

let seq = 0;
const nextId = (): string => String(++seq);

export function comment(login: string, body: string, minute: number, updated?: number): Comment {
  return {
    id: nextId(),
    author: actor(login),
    body,
    createdAt: at(minute),
    ...(updated === undefined ? {} : { updatedAt: at(updated) }),
  };
}

export function review(
  login: string,
  state: Review["state"],
  minute: number,
  extra: { body?: string; commit?: string } = {},
): Review {
  return {
    id: nextId(),
    author: actor(login),
    state,
    body: extra.body ?? "",
    submittedAt: at(minute),
    ...(extra.commit === undefined ? {} : { commit: extra.commit }),
  };
}

export function thread(
  login: string,
  body: string,
  extra: Partial<ReviewThread> = {},
): ReviewThread {
  return {
    id: nextId(),
    resolved: false,
    path: "src/widget.ts",
    line: 12,
    author: actor(login),
    body,
    createdAt: at(1),
    replies: [],
    ...extra,
  };
}

export function activity(parts: Partial<PrActivity> = {}): PrActivity {
  return {
    head: HEAD,
    comments: [],
    reviews: [],
    threads: [],
    checks: [],
    requestedReviewers: [],
    ...parts,
  };
}

export function policy(overrides: Partial<ReviewerPolicy> = {}): ReviewerPolicy {
  return {
    maxSummonsPerHead: 3,
    silenceMinutes: 20,
    summonIdentity: "bot",
    autoReviewsOnPush: false,
    allowTimeBoundApproval: false,
    ...overrides,
  };
}

export function receipt(minute: number, attempt = 1, head: string = HEAD): SummonReceipt {
  return { head, attempt, at: at(minute) };
}

/** A summon context that records what the reviewer asked the host to do. */
export function recordingContext(
  attempt = 1,
  own: readonly Comment[] = [],
): {
  context: SummonContext;
  calls: { kind: "comment" | "request"; value: string; as?: ForgeIdentity }[];
} {
  const calls: { kind: "comment" | "request"; value: string; as?: ForgeIdentity }[] = [];
  const context: SummonContext = {
    pr: { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 },
    head: HEAD,
    attempt,
    now: new Date(at(0)),
    markerNamespace: "hail",
    listOwnComments: () => Promise.resolve(own),
    postComment(body, options) {
      calls.push({
        kind: "comment",
        value: body,
        ...(options?.as === undefined ? {} : { as: options.as }),
      });
      return Promise.resolve();
    },
    requestReview(logins) {
      calls.push({ kind: "request", value: logins.join(",") });
      return Promise.resolve();
    },
  };
  return { context, calls };
}
