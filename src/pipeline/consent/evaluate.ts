import type { Actor, ConsentMode, ConsentPolicy } from "../../forge/types.js";
import type { Readable } from "../types.js";
import { unreadable } from "../types.js";
import { compileBranchPattern } from "./branchPattern.js";
import type {
  ConsentContext,
  ConsentDecision,
  ConsentFacts,
  ConsentReason,
  IdentifiedActor,
} from "./types.js";
import { identified, isSelfAccount, isTrustedAccount, mayOptIn, selfIds } from "./types.js";

const NO_SELF_ID = "the bot's account id is not configured, so the bot cannot be recognised";
const FORK_DETAIL =
  "the head is in a fork, and Hail works on a listed bot only in the same repository";
const BRANCH_DETAIL = "a branch name asks no person, and a pull request by a listed bot needs one";
const FOREIGN_COMMIT =
  "a commit is linked to an account other than the listed bot, or to none, so the opt-in does not count";

/** The author when it is a listed bot and not Hail itself, or null. A trusted person stays a person. */
function listedAuthor(ctx: ConsentContext, actor: Actor): IdentifiedActor | null {
  const known = identified(actor);
  if (known === null || isSelfAccount(ctx, known) || isTrustedAccount(ctx, known)) return null;
  return ctx.isListedBotAuthor?.(known) === true ? known : null;
}

/**
 * A person who may opt in: identified, not a bot, not the listed bot, not
 * Hail, and allowed now. An account the host does not flag (`isBot` omitted)
 * counts as a person when the rest holds.
 */
function personGave(ctx: ConsentContext, actor: Actor | null | undefined, botId: string): boolean {
  const known = identified(actor);
  if (known === null || known.isBot === true || known.id === botId || isSelfAccount(ctx, known)) {
    return false;
  }
  return mayOptIn(ctx, known);
}

/** Puts the listed-bot mark on a decision, then requires bot-only commits when it would grant. */
function finishListed(decision: ConsentDecision, facts: ConsentFacts): ConsentDecision {
  const marked: ConsentDecision = { ...decision, listedBot: true };
  if (!marked.granted) return marked;
  const read = facts.botCommits;
  if (read === undefined) {
    return {
      ...marked,
      granted: false,
      reason: "unreadable",
      detail: "the commits of the pull request could not be read",
    };
  }
  if (!read.ok) return { ...unread(marked.mode, "commits", read, true), listedBot: true };
  if (!read.value)
    return { ...marked, granted: false, reason: "foreign-commit", detail: FOREIGN_COMMIT };
  return marked;
}

/** Who asked for the bot, once the bot is among the requested reviewers. */
function reviewByPerson(
  mode: ConsentMode,
  facts: ConsentFacts,
  ctx: ConsentContext,
  botId: string,
): ConsentDecision {
  const grant = facts.reviewGrant ?? unreadable("unreadable", "not read");
  if (!grant.ok) return unread(mode, "who requested the review", grant, true);
  if (grant.value === null || !personGave(ctx, grant.value.actor, botId)) {
    return no(
      mode,
      "granter-untrusted",
      grant.value === null
        ? "the forge did not say who requested the review"
        : "the account that requested the review may not opt a pull request in",
    );
  }
  return signal(mode, true);
}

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
 * - Under `label`, the label alone is never consent: the account that applied
 *   it must be allowed to opt in now, and it is identified by the forge, not
 *   by the event that reported the label.
 * - The author allowlist is checked first. An untrusted or unreadable author
 *   ends the decision before any opt-in signal is looked at, except a bot
 *   listed in `trust.bot_authors`: that pull request may be worked on only
 *   after a trusted person opts it in, and the account itself stays untrusted.
 * - `granted` is true only when the policy's signal was positively observed.
 *   An unreadable fact, an unusable policy and an unknown mode are all "no".
 * - Under `command`, the stored grant counts only while the person who gave
 *   it may still opt a pull request in.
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
  const listed = listedAuthor(ctx, facts.author.value);
  if (listed === null && !isTrustedAccount(ctx, facts.author.value)) {
    return { mode, granted: false, authorTrusted: false, reason: "author-untrusted" };
  }
  if (listed !== null && facts.headIsFork === true)
    return finishListed(no(mode, "not-opted-in", FORK_DETAIL), facts);
  if (listed !== null && policy.mode === "branch") {
    return finishListed(no(mode, "not-opted-in", BRANCH_DETAIL), facts);
  }
  if (policy.mode !== "branch" && selfIds(ctx).length === 0) {
    const invalid = no(mode, "policy-invalid", NO_SELF_ID);
    return listed === null ? invalid : finishListed(invalid, facts);
  }
  const allows = (actor: Actor | null | undefined): boolean =>
    listed === null ? mayOptIn(ctx, actor) : personGave(ctx, actor, listed.id);
  let decision: ConsentDecision;
  switch (policy.mode) {
    case "label": {
      if (policy.label === "") {
        decision = no(mode, "policy-invalid", "the consent label is empty");
        break;
      }
      if (!facts.labels.ok) {
        decision = unread(mode, "labels", facts.labels, true);
        break;
      }
      if (!facts.labels.value.includes(policy.label)) {
        decision = no(mode, "not-opted-in");
        break;
      }
      // The label is there. Who put it there decides whether it is consent.
      if (!facts.labelGrant.ok) {
        decision = unread(mode, "label grant", facts.labelGrant, true);
        break;
      }
      const grant = facts.labelGrant.value;
      if (grant === null) {
        decision = no(
          mode,
          "granter-untrusted",
          "the forge did not say who applied the consent label",
        );
        break;
      }
      decision = allows(grant.actor)
        ? signal(mode, true)
        : no(
            mode,
            "granter-untrusted",
            "the account that applied the consent label may not opt a pull request in",
          );
      break;
    }
    case "reviewer": {
      const reviewers = facts.requestedReviewers;
      if (!reviewers.ok) {
        decision = unread(mode, "requested reviewers", reviewers, true);
        break;
      }
      const asked = reviewers.value.some((actor) => isSelfAccount(ctx, actor));
      decision =
        listed === null
          ? signal(mode, asked)
          : asked
            ? reviewByPerson(mode, facts, ctx, listed.id)
            : no(mode, "not-opted-in");
      break;
    }
    case "command": {
      if (!facts.command.ok) {
        decision = unread(mode, "command state", facts.command, true);
        break;
      }
      const record = facts.command.value;
      if (record === null) {
        decision = no(mode, "not-opted-in");
        break;
      }
      if (record.state !== "on") {
        decision = no(mode, "opted-out");
        break;
      }
      decision = allows({ login: record.by, id: record.byId })
        ? signal(mode, true)
        : no(
            mode,
            "not-opted-in",
            listed === null
              ? "the account that opted in is no longer trusted"
              : "the account that opted in may not opt a pull request in",
          );
      break;
    }
    case "branch": {
      const matches = compileBranchPattern(policy.pattern);
      if (matches === null) {
        decision = no(mode, "policy-invalid", "the branch pattern is unusable");
        break;
      }
      if (!facts.headBranch.ok) {
        decision = unread(mode, "head branch", facts.headBranch, true);
        break;
      }
      decision = signal(mode, matches(facts.headBranch.value));
      break;
    }
    default:
      decision = no(mode, "policy-invalid", "unknown consent mode");
  }
  return listed === null ? decision : finishListed(decision, facts);
}
