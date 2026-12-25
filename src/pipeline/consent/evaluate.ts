import type { ConsentMode, ConsentPolicy } from "../../forge/types.js";
import type { Readable } from "../types.js";
import { compileBranchPattern } from "./branchPattern.js";
import type { ConsentContext, ConsentDecision, ConsentFacts, ConsentReason } from "./types.js";
import { isSelfAccount, isTrustedAccount, selfIds } from "./types.js";

const NO_SELF_ID = "the bot's account id is not configured, so the bot cannot be recognised";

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
 * The role check for a grant, decided on the stable account id alone: never
 * the bot itself, never an account without an id. No login is consulted, with
 * or without a role check supplied by the installation.
 */
function mayOptIn(
  ctx: ConsentContext,
  actor: { readonly id: string; readonly login: string },
): boolean {
  if (typeof actor.id !== "string" || actor.id === "" || isSelfAccount(ctx, actor)) return false;
  return ctx.mayOptIn === undefined ? ctx.isTrustedAuthor(actor) : ctx.mayOptIn(actor);
}

/**
 * Decides consent for one pull request. Pure: facts in, decision out.
 *
 * Invariants:
 * - Under `label`, the label alone is never consent: the account that applied
 *   it must be allowed to opt in now, and it is identified by the forge, not
 *   by the event that reported the label.
 * - The author allowlist is checked first. An untrusted or unreadable author
 *   ends the decision before any opt-in signal is looked at.
 * - `granted` is true only when the policy's signal was positively observed.
 *   An unreadable fact, an unusable policy and an unknown mode are all "no".
 * - Under `command`, the stored grant counts only while the person who gave
 *   it is still trusted.
 * - Every identity question is answered on the forge's stable account id. An
 *   author, granter or commander without an id is not trusted, and where a
 *   mode has to recognise the bot (`label`, `reviewer`, `command`) a missing
 *   bot account id is "no", never "nobody is the bot".
 */
export function evaluateConsent(
  policy: ConsentPolicy,
  facts: ConsentFacts,
  ctx: ConsentContext,
): ConsentDecision {
  const mode = policy.mode;
  if (!facts.author.ok) return unread(mode, "author", facts.author, false);
  if (!isTrustedAccount(ctx, facts.author.value)) {
    return { mode, granted: false, authorTrusted: false, reason: "author-untrusted" };
  }
  if (policy.mode !== "branch" && selfIds(ctx).length === 0) {
    return no(mode, "policy-invalid", NO_SELF_ID);
  }
  switch (policy.mode) {
    case "label": {
      if (policy.label === "") return no(mode, "policy-invalid", "the consent label is empty");
      if (!facts.labels.ok) return unread(mode, "labels", facts.labels, true);
      if (!facts.labels.value.includes(policy.label)) return no(mode, "not-opted-in");
      // The label is there. Who put it there decides whether it is consent.
      if (!facts.labelGrant.ok) return unread(mode, "label grant", facts.labelGrant, true);
      const grant = facts.labelGrant.value;
      if (grant === null) {
        return no(mode, "granter-untrusted", "the forge did not say who applied the consent label");
      }
      if (!mayOptIn(ctx, grant.actor)) {
        return no(
          mode,
          "granter-untrusted",
          "the account that applied the consent label may not opt a pull request in",
        );
      }
      return signal(mode, true);
    }
    case "reviewer": {
      const reviewers = facts.requestedReviewers;
      if (!reviewers.ok) return unread(mode, "requested reviewers", reviewers, true);
      return signal(
        mode,
        reviewers.value.some((actor) => isSelfAccount(ctx, actor)),
      );
    }
    case "command": {
      if (!facts.command.ok) return unread(mode, "command state", facts.command, true);
      const record = facts.command.value;
      if (record === null) return no(mode, "not-opted-in");
      if (record.state !== "on") return no(mode, "opted-out");
      if (!isTrustedAccount(ctx, { login: record.by, id: record.byId })) {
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
