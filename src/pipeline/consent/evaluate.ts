import type { ConsentMode, ConsentPolicy } from "../../forge/types.js";
import type { Readable } from "../types.js";
import { compileBranchPattern } from "./branchPattern.js";
import type { ConsentContext, ConsentDecision, ConsentFacts, ConsentReason } from "./types.js";

function no(mode: ConsentMode, reason: ConsentReason, detail?: string): ConsentDecision {
  const base = { mode, granted: false, authorTrusted: true, reason };
  return detail === undefined ? base : { ...base, detail };
}

function unread(
  mode: ConsentMode,
  fact: string,
  read: Readable<unknown>,
  authorTrusted: boolean,
): ConsentDecision {
  const reason: ConsentReason =
    !read.ok && read.why === "rate-limited" ? "rate-limited" : "unreadable";
  return { mode, granted: false, authorTrusted, reason, detail: `${fact} could not be read` };
}

function signal(mode: ConsentMode, present: boolean): ConsentDecision {
  return present
    ? { mode, granted: true, authorTrusted: true, reason: "granted" }
    : no(mode, "not-opted-in");
}

/**
 * Decides consent for one pull request. Pure: facts in, decision out.
 *
 * Invariants:
 * - The author allowlist is checked first. An untrusted or unreadable author
 *   ends the decision before any opt-in signal is looked at.
 * - `granted` is true only when the policy's signal was positively observed.
 *   An unreadable fact, an unusable policy and an unknown mode are all "no".
 * - Under `command`, the stored grant counts only while the person who gave
 *   it is still trusted.
 */
export function evaluateConsent(
  policy: ConsentPolicy,
  facts: ConsentFacts,
  ctx: ConsentContext,
): ConsentDecision {
  const mode = policy.mode;
  if (!facts.author.ok) return unread(mode, "author", facts.author, false);
  if (!ctx.isTrustedAuthor(facts.author.value)) {
    return { mode, granted: false, authorTrusted: false, reason: "author-untrusted" };
  }
  switch (policy.mode) {
    case "label": {
      if (policy.label === "") return no(mode, "policy-invalid", "the consent label is empty");
      if (!facts.labels.ok) return unread(mode, "labels", facts.labels, true);
      return signal(mode, facts.labels.value.includes(policy.label));
    }
    case "reviewer": {
      const reviewers = facts.requestedReviewers;
      if (!reviewers.ok) return unread(mode, "requested reviewers", reviewers, true);
      return signal(
        mode,
        reviewers.value.some((actor) => ctx.isSelf(actor.login)),
      );
    }
    case "command": {
      if (!facts.command.ok) return unread(mode, "command state", facts.command, true);
      const record = facts.command.value;
      if (record === null) return no(mode, "not-opted-in");
      if (record.state !== "on") return no(mode, "opted-out");
      if (ctx.isSelf(record.by) || !ctx.isTrustedAuthor(record.by)) {
        return no(mode, "not-opted-in", "the account that opted in is no longer trusted");
      }
      return signal(mode, true);
    }
    case "branch": {
      const matches = compileBranchPattern(policy.pattern);
      if (matches === null) return no(mode, "policy-invalid", "the branch pattern is unusable");
      if (!facts.headBranch.ok) return unread(mode, "head branch", facts.headBranch, true);
      return signal(mode, matches(facts.headBranch.value));
    }
    default:
      return no(mode, "policy-invalid", "unknown consent mode");
  }
}
