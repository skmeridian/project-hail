import type { Actor, ApprovalSummary, PullRequest, RulesLeftToHost } from "../../forge/types.js";
import type { StrictBlocker } from "../types.js";
import type { ChecksInput, GateContext } from "./inputs.js";
import { block, inlineName, need, unread } from "./predicateKit.js";
import type { Predicate } from "./predicateKit.js";

const ID = "host-rules";

/** Whether an approval can count towards the host's rule at all, whoever pushed last. */
export interface ApprovalFacts {
  readonly approval: ApprovalSummary;
  readonly pull: Pick<PullRequest, "headSha" | "author">;
  /** Stable account ids that are Hail itself. */
  readonly selfIds: readonly string[];
  readonly lastPusher: Actor;
}

const known = (id: string | undefined): id is string => id !== undefined && id !== "";

/**
 * How many people approve exactly this head, counted so strictly that every
 * way in which a host may count is covered (dismissal of stale approvals,
 * approval after the last push). Pure.
 *
 * Counted once per person, by their latest record: approved, at the current
 * head, by an account the host says may approve here. Never counted: Hail,
 * any other bot, the author, whoever pushed last, and an account without a
 * stable id. An author or a pusher without an id counts nobody, because it
 * could be any of them.
 */
export function strictApprovals({ approval, pull, selfIds, lastPusher }: ApprovalFacts): number {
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
      record.approver.isBot === false,
  ).length;
}

const bound = (source: RulesLeftToHost): boolean => source.mayBypass === false;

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

/** The approvals the rules ask for. Null: enough, or none are asked for. */
function approvalBlocker(
  sources: readonly RulesLeftToHost[],
  host: NonNullable<ChecksInput["hostRules"]>,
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
  // The host's own verdict is needed in every case. It is never enough by itself where Hail may bypass the rule.
  if (approval.state !== "approved") {
    return missing("The code host still asks for a review.");
  }
  const strict = sources.filter((source) => !bound(source) && (source.terms?.approvals ?? 0) > 0);
  if (strict.length === 0) return null;
  if (facts.selfIds.length === 0) {
    return block(
      ID,
      "own-account-unknown",
      "Hail does not know its own account id, so it cannot tell its own approval from another one.",
      "refuse",
    );
  }
  if (headIsFork) {
    return block(
      ID,
      "last-pusher-unknown",
      "The head is in a fork, where Hail cannot see who pushed last, so it cannot tell which approvals count. A person can merge this pull request.",
      "refuse",
    );
  }
  const read = host.lastPusher;
  if (read === null) {
    // Nothing to wait for: this code host never says it.
    return block(
      ID,
      "last-pusher-unknown",
      "This code host does not tell Hail who pushed last, so it cannot tell which approvals count. A person can merge this pull request.",
      "refuse",
    );
  }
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
 * The rules of the code host about a merge, beyond its required checks.
 * Today: the approvals. One evaluation for every source of rules.
 *
 * Invariants:
 * - Where the host may let Hail's account past a rule, Hail proves the rule
 *   itself. A rule it cannot prove refuses, and is named.
 * - Where the host says that the account is bound, its own verdict is proof.
 *   It is still asked for, because in shadow mode no merge is tried that the
 *   host could refuse.
 * - Where Hail may bypass a rule, its own approval never counts for it.
 * - Resolved conversations are not looked at here: `threads-resolved` asks
 *   for more than any host rule does.
 */
export const hostRules: Predicate = {
  id: ID,
  inputs: ["pr", "approval"],
  check: (snapshot, context: GateContext) => {
    const host = context.inputs.checks.hostRules;
    if (host === undefined) return "pass";
    const { sources } = host;
    const unprovable = sources
      .filter((source) => !bound(source))
      .map((source) => ({
        ...source,
        rules: [
          ...source.rules,
          ...(source.terms?.codeOwners === true ? ["code owner review"] : []),
        ],
      }))
      .filter((source) => source.rules.length > 0);
    if (unprovable.length > 0) {
      return block(ID, "host-rules-bypass", bypassText(unprovable), "refuse");
    }
    const pull = need(snapshot.pr);
    const { selfIds, botId } = context.inputs.replyAuthors;
    const facts = {
      approval: need(snapshot.approval),
      pull,
      selfIds: selfIds ?? (botId === null ? [] : [botId]),
    };
    return approvalBlocker(sources, host, facts, pull.headIsFork) ?? "pass";
  },
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};
