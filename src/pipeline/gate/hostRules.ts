import { isListedBot } from "../../forge/types.js";
import type { Actor, ApprovalSummary, BotAccounts, PullRequest } from "../../forge/types.js";
import type { RulesLeftToHost, UnreadRules } from "../../forge/types.js";
import type { Readable, StrictBlocker } from "../types.js";
import type { GateConfig, GateContext, HostRules } from "./inputs.js";
import { block, inlineName, need, unread } from "./predicateKit.js";
import type { Predicate } from "./predicateKit.js";

const ID = "host-rules";

const NO_BOTS: BotAccounts = { ids: [], logins: [] };

/** How many unsigned commits a notice names. */
const MAX_COMMITS = 5;

/** Merge modes in which Hail writes no merge, so no method and no queue is at stake. */
const WRITES_NOTHING: ReadonlySet<string> = new Set(["manual", "dry-run"]);

type ReadRules = Extract<HostRules, { state: "read" }>;

/** Whether an approval can count towards the host's rule at all, whoever pushed last. */
export interface ApprovalFacts {
  readonly approval: ApprovalSummary;
  readonly pull: Pick<PullRequest, "headSha" | "author">;
  /** Stable account ids that are Hail itself. */
  readonly selfIds: readonly string[];
  /** Every bot the installation lists, for bots the host does not flag. */
  readonly bots?: BotAccounts | undefined;
  readonly lastPusher: Actor;
  /** Whether a change of the base branch voided an approval that the code host still counts. */
  readonly voided?: boolean;
}

const known = (id: string | undefined): id is string => id !== undefined && id !== "";

/**
 * How many people approve exactly this head, counted so strictly that every
 * way in which a host may count is covered (dismissal of stale approvals,
 * approval after the last push). Pure.
 *
 * Counted once per person, by their latest record: approved, at the current
 * head, by an account the host says may approve here. Never counted: Hail,
 * any other bot (flagged by the host or listed), the author, whoever pushed last, and an account without a
 * stable id. An author or a pusher without an id counts nobody, because it
 * could be any of them.
 */
export function strictApprovals(facts: ApprovalFacts): number {
  const { approval, pull, selfIds, bots = NO_BOTS, lastPusher } = facts;
  if (!known(pull.author.id) || !known(lastPusher.id)) return 0;
  const excluded = new Set([...selfIds, pull.author.id, lastPusher.id]);
  const latest = new Map<string, ApprovalSummary["approvers"][number]>();
  for (const record of approval.approvers) {
    const { id } = record.approver;
    if (!known(id)) continue;
    const before = latest.get(id);
    if (before === undefined || before.at <= record.at) latest.set(id, record);
  }
  return [...latest].filter(
    ([id, record]) =>
      !excluded.has(id) &&
      record.state === "approved" &&
      record.commit === pull.headSha &&
      record.canApprove === true &&
      record.approver.isBot === false &&
      !isListedBot(record.approver, bots),
  ).length;
}

/**
 * Whether the code host confirmed that Hail's account is held by these rules.
 * The one place that decides it.
 *
 * Invariant: only a clear "cannot bypass" counts. "Not known" is not "bound".
 */
export function isBound(rules: Pick<RulesLeftToHost, "mayBypass">): boolean {
  return rules.mayBypass === false;
}

/**
 * The refusal for rules of the code host that could not be read. Shared by
 * `checks-green` and `host-rules`, so a notice says it once. Pure.
 */
export function unreadRules(predicate: string, parts: readonly UnreadRules[]): StrictBlocker {
  const which = parts.map(({ rules, permission }) => `${rules} (needs ${permission})`).join(", ");
  const text =
    `What the code host requires could not all be read${which === "" ? "" : `: ${which}`}. ` +
    "Hail does not merge, because the bot account may be able to bypass the rules it cannot see. " +
    "Give the bot account that read permission. Naming the checks in checks.required does not lift this.";
  return block(predicate, "required-unread", text, "refuse");
}

/** The notice about rules Hail cannot prove and may be able to bypass. Pure. */
function bypassText(left: readonly RulesLeftToHost[]): string {
  const rules = left.flatMap((source) => source.rules.map(inlineName)).join(", ");
  return [
    `The code host has rules for this branch that Hail does not check yet: ${rules}.`,
    left.some((source) => source.mayBypass === true)
      ? "The bot account may be able to merge against them, so Hail does not merge."
      : "The code host did not say that the bot account is bound by them, so Hail does not merge.",
    ...(left.every((source) => source.confirmable)
      ? [
          "Take the bot account off the bypass list of the ruleset. Hail goes on when the code host confirms that the account cannot bypass it.",
        ]
      : ["This is a limit of Hail, not a mistake in the setup."]),
    "A person can merge this pull request.",
  ].join(" ");
}

/** The reason code of {@link unknownPush}. */
export const PUSH_UNKNOWN = "push-permission-unknown";

/** That nobody can know whether the branch lets Hail push: one text for the gate and `config check`. */
export const PUSH_UNKNOWN_TEXT =
  "The code host says that Hail may not push to this branch, and it does not show that Hail's credential may write contents at all. " +
  "A credential that may only read can push nowhere, so this does not tell whether a rule restricts who may push here.";

function unknownPush(): StrictBlocker {
  return block(
    ID,
    PUSH_UNKNOWN,
    `${PUSH_UNKNOWN_TEXT} Hail does not merge. Give its account the permission to write contents, or let a person merge this pull request.`,
    "refuse",
  );
}

/**
 * What the gate left open because the repository is in shadow mode, as an open
 * condition of the decision. Null: nothing. Pure.
 *
 * Invariant: whoever turns a pass of the gate into "would merge" or into a
 * merge asks here first.
 */
export function openPush(rules: HostRules): StrictBlocker | null {
  return rules.state === "read" && rules.pushUnknown === "leave-open"
    ? block(ID, PUSH_UNKNOWN, PUSH_UNKNOWN_TEXT, "park")
    : null;
}

/** The merge Hail plans, held against what the rules allow. Null: allowed, or Hail writes no merge. */
function planBlocker(
  sources: readonly RulesLeftToHost[],
  plan: GateConfig["plannedMerge"],
): StrictBlocker | null {
  if (plan !== undefined && WRITES_NOTHING.has(plan.mode)) return null;
  const queued = sources.some(({ terms }) => terms?.queue === true);
  if (queued) {
    return plan?.mode === "queue"
      ? null
      : block(
          ID,
          "merge-queue-required",
          "The code host requires the merge queue for this branch, and Hail is not configured to use it (`merge.mode: queue`).",
          "refuse",
        );
  }
  for (const { terms } of sources) {
    const methods = terms?.methods ?? null;
    if (methods === null || methods.some((method) => method === plan?.strategy)) continue;
    const allowed = methods.length === 0 ? "none Hail knows" : methods.join(", ");
    return block(
      ID,
      "merge-method-not-allowed",
      `The code host does not allow the configured merge strategy on this branch. Allowed: ${allowed}. Change \`merge.strategy\`.`,
      "refuse",
    );
  }
  return rebaseBlocker(sources, plan);
}

/**
 * A rebase merge where signatures are required. The code host writes the
 * commits anew and cannot sign them for their authors, so signed commits go
 * in and unsigned ones come out. Asked for a bound account too: the host
 * would refuse that merge. A merge queue uses its own method, not this one.
 */
function rebaseBlocker(
  sources: readonly RulesLeftToHost[],
  plan: GateConfig["plannedMerge"],
): StrictBlocker | null {
  if (plan?.strategy !== "rebase" || plan.mode === "queue") return null;
  if (!signaturesAsked(sources)) return null;
  const others = (["squash", "merge"] as const).filter((method) =>
    sources.every(({ terms }) => terms?.methods?.includes(method) ?? true),
  );
  return block(
    ID,
    "rebase-loses-signatures",
    `The code host requires signed commits on this branch, and a rebase merge replaces the commits of the pull request with unsigned ones. ${
      others.length > 0
        ? `Set \`merge.strategy\` to ${others.map(inlineName).join(" or ")}.`
        : "The rules allow no other merge method, so a person has to rebase, sign and push the commits, or the rules have to change."
    }`,
    "refuse",
  );
}

/**
 * The refusal that holds for every pull request into a branch, whatever is in
 * it: a rule Hail cannot prove and may be able to bypass, rules it was not
 * shown, a right to push that nobody can know, or a planned merge the rules do
 * not allow. Null: none of these. Pure.
 *
 * Invariant: the gate and `hail config check --online` both ask here, so the
 * check cannot promise a merge that the gate refuses for good.
 */
export function standingRefusal(
  host: Pick<ReadRules, "sources" | "hidden" | "pushUnknown"> & {
    /** Whether this code host tells which commits are signed. */
    readonly seesSignatures: boolean;
  },
  plan: GateConfig["plannedMerge"],
): StrictBlocker | null {
  const { sources, hidden, seesSignatures } = host;
  const unprovable = sources
    .filter((source) => !isBound(source))
    .map((source) => ({
      ...source,
      rules: [
        ...source.rules,
        ...(source.terms?.signed === true && !seesSignatures ? ["signed commits"] : []),
        ...(source.terms?.codeOwners === true ? ["code owner review"] : []),
      ],
    }))
    .filter((source) => source.rules.length > 0);
  if (unprovable.length > 0) {
    return block(ID, "host-rules-bypass", bypassText(unprovable), "refuse");
  }
  if (hidden !== null) return unreadRules(ID, hidden);
  return planBlocker(sources, plan) ?? (host.pushUnknown === "refuse" ? unknownPush() : null);
}

/** Whether the rules ask for signed commits, whoever is held by them. The one place that decides it. */
export function signaturesAsked(sources: readonly RulesLeftToHost[]): boolean {
  return sources.some(({ terms }) => terms?.signed === true);
}

/**
 * The signatures the rules ask for. Null: the code host verified every
 * commit, or no rule asks. Asked for a bound account too: the host would
 * refuse that merge, and in shadow mode no merge is tried that could tell.
 *
 * Hail signs nothing, so a commit of its own that was never pushed counts as
 * unsigned, whatever is known of the others.
 */
function signatureBlocker(
  sources: readonly RulesLeftToHost[],
  { unsigned, unpushed }: ReadRules,
  headSha: string,
): StrictBlocker | null {
  if (!signaturesAsked(sources)) return null;
  const own = unpushed === true ? [headSha] : [];
  if (own.length === 0) {
    // A host that never tells holds a bound account to the rule itself; any other was refused before.
    if (unsigned === null) return null;
    if (!unsigned.ok) return unread(ID, unsigned, "Could not read which commits are signed.");
  }
  const found = [...own, ...(unsigned?.ok === true ? unsigned.value : [])];
  if (found.length === 0) return null;
  const named = found.slice(0, MAX_COMMITS).map((sha) => sha.slice(0, 7));
  const more =
    found.length > named.length ? ` and ${String(found.length - named.length)} more` : "";
  return block(
    ID,
    "commits-not-signed",
    `The code host requires signed commits on this branch and does not call these verified: ${named.join(", ")}${more}. Hail does not sign its own commits. A person can sign them again and push, or merge this pull request.`,
    "refuse",
  );
}

/**
 * Who pushed last, as far as it was read; or why Hail can never tell which
 * approvals count here, whoever gives them. Pure.
 */
function pusherOf(
  { lastPusher }: ReadRules,
  selfIds: readonly string[],
  headIsFork: boolean,
): { readonly read: Readable<Actor | null> } | { readonly never: StrictBlocker } {
  if (selfIds.length === 0) {
    const text =
      "Hail does not know its own account id, so it cannot tell its own approval from another one.";
    return { never: block(ID, "own-account-unknown", text, "refuse") };
  }
  if (headIsFork) {
    const text =
      "The head is in a fork, where Hail cannot see who pushed last, so it cannot tell which approvals count. A person can merge this pull request.";
    return { never: block(ID, "last-pusher-unknown", text, "refuse") };
  }
  if (lastPusher === null) {
    // Nothing to wait for: this code host never says it.
    const text =
      "This code host does not tell Hail who pushed last, so it cannot tell which approvals count. A person can merge this pull request.";
    return { never: block(ID, "last-pusher-unknown", text, "refuse") };
  }
  return { read: lastPusher };
}

/** The approvals the rules ask for. Null: enough, or none are asked for. */
function approvalBlocker(
  sources: readonly RulesLeftToHost[],
  host: ReadRules,
  facts: Omit<ApprovalFacts, "lastPusher">,
  headIsFork: boolean,
): StrictBlocker | null {
  const { approval, pull } = facts;
  const asks = sources.some(
    ({ terms }) => (terms?.approvals ?? 0) > 0 || terms?.codeOwners === true,
  );
  if (!asks) return null;
  const missing = (detail: string): StrictBlocker =>
    block(
      ID,
      "approvals-missing",
      `The code host requires an approval that commit ${pull.headSha.slice(0, 7)} does not have. ${detail}`,
      "park",
    );
  const strict = sources.filter((source) => !isBound(source) && (source.terms?.approvals ?? 0) > 0);
  const pusher = pusherOf(host, facts.selfIds, headIsFork);
  if (host.unpushed === true) {
    // What would refuse with every approval refuses here too; the approvals themselves are open.
    if (strict.length > 0 && "never" in pusher) return pusher.never;
    const text =
      "The code host requires approvals, and people can approve this commit only after it was pushed. Approvals of an earlier commit do not count for it.";
    return block(ID, "approvals-after-push", text, "park");
  }
  // The host's own verdict is needed in every case. It is never enough by itself where Hail may bypass the rule.
  if (approval.state !== "approved") {
    return missing(
      approval.state === "changes_requested"
        ? "A request for changes is still open there. Its author can approve, or somebody with the right to do so can dismiss it on the code host."
        : "The code host still asks for a review.",
    );
  }
  const asksHost = sources.some(
    (source) =>
      source.terms?.codeOwners === true || (isBound(source) && (source.terms?.approvals ?? 0) > 0),
  );
  if (facts.voided === true && asksHost) {
    // The code host's own verdict still rests on it, and Hail cannot count in the host's place.
    return missing("An approval that the code host counts is from before the base branch changed.");
  }
  if (strict.length === 0) return null;
  if ("never" in pusher) return pusher.never;
  const { read } = pusher;
  if (!read.ok) return unread(ID, read, "Could not read who pushed the current commit.");
  const lastPusher = read.value;
  if (lastPusher === null) {
    // The push may not be listed yet. The wait has the gate's usual limit and then refuses.
    return block(
      ID,
      "last-pusher-unknown",
      "The code host does not name who pushed the current commit (yet), so Hail cannot tell which approvals count.",
      "wait",
    );
  }
  const count = strictApprovals({ ...facts, lastPusher });
  const needed = Math.max(
    ...strict.map(({ terms }) => {
      const extra = terms?.extraForBotAuthor === true && pull.author.isBot !== false ? 1 : 0;
      return (terms?.approvals ?? 0) + extra;
    }),
  );
  if (count >= needed) return null;
  return missing(
    `${String(needed)} needed, ${String(count)} counted. Hail counts only people who may approve here and approved exactly this commit: not itself or another bot, not the author, and not whoever pushed last.`,
  );
}

/**
 * The rules of the code host about a merge, beyond its required checks:
 * approvals, the merge method, the merge queue and signed commits. One
 * evaluation for every source of rules.
 *
 * Invariants:
 * - Where the host may let Hail's account past a rule, Hail proves the rule
 *   itself. A rule it cannot prove refuses, and is named.
 * - Where the host says that the account is bound, its own verdict is proof.
 *   It is still asked for, because in shadow mode no merge is tried that the
 *   host could refuse. The host would count an approval by Hail in it, so
 *   Hail never approves; a test holds `src/` to that.
 * - Where Hail may bypass a rule, its own approval never counts for it.
 * - Resolved conversations are not looked at here: `threads-resolved` asks
 *   for more than any host rule does.
 * - Without facts it never passes: a read that failed waits, and rules the
 *   host did not show refuse. Only a host that cannot tell its rules at all
 *   passes, because there is nothing to ask for. In shadow mode the answer
 *   keeps that open (`RULES_UNCHECKED`).
 * - A commit that was never pushed has no approval. Those of the pushed head
 *   are not looked at, and whatever refuses still refuses.
 */
export const hostRules: Predicate = {
  id: ID,
  inputs: ["pr", "approval"],
  check: (snapshot, context: GateContext) => {
    const host = context.inputs.checks.hostRules;
    if (host.state === "not-asked") return "pass";
    if (host.state === "unread") {
      return unread(ID, host.cause, "Could not read what the code host requires for a merge.");
    }
    const { sources } = host;
    const refusal = standingRefusal(
      { ...host, seesSignatures: host.unsigned !== null },
      context.config.plannedMerge,
    );
    if (refusal !== null) return refusal;
    const pull = need(snapshot.pr);
    const { selfIds, botId, bots } = context.inputs.replyAuthors;
    const facts = {
      approval: need(snapshot.approval),
      voided: snapshot.voided !== undefined,
      pull,
      selfIds: selfIds ?? (botId === null ? [] : [botId]),
      bots,
    };
    return (
      signatureBlocker(sources, host, pull.headSha) ??
      approvalBlocker(sources, host, facts, pull.headIsFork) ??
      "pass"
    );
  },
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};
