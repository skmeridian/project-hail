/**
 * Contracts of the optional rules catalogue. A rule is a pure function over
 * facts the host has already read: no model call, no IO, no clock.
 */
import type { z } from "zod";
import type {
  ApprovalSummary,
  BotAccounts,
  ChangedFile,
  CheckRun,
  PullRequest,
} from "../../forge/types.js";
import type { ApproverRole } from "../../pipeline/types.js";
import type { RuleId, RuleParams } from "./params.js";

/** The facts a rule can ask for. A rule is evaluated only when every one it declares was read. */
export type RuleNeed =
  "pr" | "labels" | "approval" | "approverRoles" | "files" | "commits" | "checks";

/** One commit of the pull request. `message` and `emails` are untrusted text. */
export interface RuleCommit {
  readonly sha: string;
  readonly message: string;
  /** Number of parent commits; two or more is a merge. */
  readonly parents: number;
  /** The addresses the commit states for its author and its committer. Personal data: only ever compared. */
  readonly emails: readonly string[];
  /** Hail pushed it itself, by Hail's own record of the push; never told from the commit's author. */
  readonly own?: boolean;
}

/**
 * What a rule is evaluated over. Only the facts the rule declares in `needs`
 * are present; reading any other throws, so a rule cannot quietly judge data
 * that was never read. Every text field is untrusted data.
 */
export interface RuleContext {
  readonly pr: PullRequest;
  readonly labels: readonly string[];
  readonly approval: ApprovalSummary;
  /** Whether each account that approved the head may approve a merge. */
  readonly approverRoles: readonly ApproverRole[];
  readonly files: readonly ChangedFile[];
  readonly commits: readonly RuleCommit[];
  readonly checks: readonly CheckRun[];
  /** Hail's own accounts and the other listed bots, for bots the forge does not flag. Always present. */
  readonly bots: BotAccounts;
}

/** One way a pull request does not meet a rule. */
export interface RuleFinding {
  /** One plain sentence built from fixed wording, counts, commit ids and configured values only: never text from the pull request. */
  readonly message: string;
  /** Changed paths that are the evidence. Untrusted: quote and bound them before posting. */
  readonly paths?: readonly string[];
  /** Something has to happen before the rule can be judged at all: its own reason, and how to stop for it. */
  readonly before?: { readonly reason: string; readonly stop: "wait" | "park" };
}

/** A rule's answer when one part of a fact it was given could not be read, and that part decides. Never a finding. */
export interface RuleUnread {
  /** What could not be read. Fixed wording. */
  readonly unread: string;
}

/** Who can waive a rule for one pull request at one head. `nobody`: the rule cannot be waived. */
export type RuleWaivableBy = "maintainer" | "operator" | "nobody";

/** The stop a rule yields, as the three parts every notice has. Fixed wording; no pull request text. */
export interface RuleNoticeText {
  readonly what: string;
  readonly why: string;
  /** What a human can do. Never empty. */
  readonly actions: readonly [string, ...string[]];
}

/**
 * One rule of the catalogue.
 *
 * Invariants: `check` is pure and total over a context holding its declared
 * `needs`; it returns an empty list exactly when the pull request meets the
 * rule, and {@link RuleUnread} when what decides was not read; and every rule
 * is `off` until a repository switches it on.
 */
export interface RuleDefinition<Id extends RuleId = RuleId> {
  readonly id: Id;
  readonly title: string;
  /** Every catalogue rule is off by default. */
  readonly defaultMode: "off";
  /** The strict schema of the rule's parameters. */
  readonly params: z.ZodType<RuleParams<Id>>;
  /** One line per parameter for the reference page: `name` and what it means. */
  readonly paramHelp: Readonly<Record<keyof RuleParams<Id> & string, string>>;
  readonly needs: readonly RuleNeed[];
  /**
   * The declared facts that decide nothing for these files. Such a fact is not
   * given to `check`, and it may be unreadable. Absent: every fact is needed.
   */
  unneeded?(files: readonly ChangedFile[], params: RuleParams<Id>): readonly RuleNeed[];
  /** True when the fixer could address a finding by changing files. A rule about the title, labels, approvals or history is never fixable: agents do not touch those. */
  readonly fixable: boolean;
  readonly waivableBy: RuleWaivableBy;
  /**
   * True when only the approval of a person can meet the rule. Its finding is
   * then a quiet wait that an approval ends, not a stop. Absent: a stop.
   */
  readonly waitsForApproval?: true;
  readonly notice: RuleNoticeText;
  check(context: RuleContext, params: RuleParams<Id>): readonly RuleFinding[] | RuleUnread;
}

/** Builds a rule with its id checked against its parameter type. */
export function defineRule<Id extends RuleId>(rule: RuleDefinition<Id>): RuleDefinition<Id> {
  return Object.freeze(rule);
}
