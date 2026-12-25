import { sameAccount } from "../../forge/types.js";
import type { ApprovalRecord, ApprovalSummary, PullRequest } from "../../forge/types.js";
import type { ApproverRole } from "../../pipeline/types.js";
import type { BotAccounts } from "./types.js";

/** Longest pull request text a rule inspects. Beyond it the text is cut, so matching time is bounded. */
export const MAX_RULE_TEXT = 65_536;

/** Longest added line a pattern is run over. */
export const MAX_RULE_LINE = 1_000;

/**
 * Untrusted text prepared for matching: cut to {@link MAX_RULE_TEXT},
 * CRLF and lone CR turned into LF, and HTML comments removed (a template's
 * hidden hint is not a description). Runs in linear time.
 */
export function visibleText(text: string): string {
  const source = text.slice(0, MAX_RULE_TEXT).replace(/\r\n?/gu, "\n");
  let out = "";
  let at = 0;
  for (;;) {
    const open = source.indexOf("<!--", at);
    if (open < 0) return out + source.slice(at);
    out += source.slice(at, open);
    const close = source.indexOf("-->", open + 4);
    // An unclosed comment hides the rest, as it does when rendered.
    if (close < 0) return out;
    at = close + 3;
  }
}

/** The lines a unified diff adds, without the `+`, each cut to {@link MAX_RULE_LINE}. Accepts LF and CRLF. */
export function addedLines(patch: string): string[] {
  const lines: string[] = [];
  for (const line of patch.split(/\r?\n/u)) {
    if (line.startsWith("+") && !line.startsWith("+++"))
      lines.push(line.slice(1, MAX_RULE_LINE + 1));
  }
  return lines;
}

/** The approvals of one head: how many count, and how many might, if the role behind them could be read. */
export interface HeadApprovals {
  readonly count: number;
  readonly unread: number;
}

/**
 * The people who approved exactly `pr`'s head and may approve a merge. The one
 * function every rule that asks for a human approval uses.
 *
 * Invariants: anybody can approve on a public repository, so an approval
 * counts only when the host read, by account id, that the account may
 * (`roles`). One by the author, by an account the forge marks as a bot, by one
 * of `bots`, by an account without an id, of another commit, or one the forge
 * ties to no commit counts for nothing. A bot is known by its id; a matching
 * login is a further reason to leave an account out, and another login never a
 * reason to count one. A role that was not read is never a yes: it is
 * `unread`, and so is every approval when no id of Hail's own is known.
 */
export function humanApprovalsAtHead(
  pr: PullRequest,
  approval: ApprovalSummary,
  roles: readonly ApproverRole[],
  bots: BotAccounts,
): HeadApprovals {
  const botIds = new Set(bots.ids.filter((id) => id !== ""));
  const botLogins = new Set(bots.logins.map((login) => login.toLowerCase()));
  // Each person's latest review decides: a later "changes requested" withdraws an approval.
  const latest = new Map<string, ApprovalRecord>();
  for (const record of approval.approvers) {
    const id = record.approver.id ?? "";
    if (id === "") continue;
    const known = latest.get(id);
    if (known === undefined || record.at >= known.at) latest.set(id, record);
  }
  let count = 0;
  let unread = 0;
  for (const [id, { approver, state, commit }] of latest) {
    if (state !== "approved" || commit !== pr.headSha) continue;
    if (approver.isBot === true || botIds.has(id)) continue;
    if (botLogins.has(approver.login.toLowerCase())) continue;
    if (sameAccount(approver, pr.author)) continue;
    const may = roles.find(({ accountId }) => accountId === id)?.mayApprove ?? "unread";
    if (may === "yes" && botIds.size > 0) count += 1;
    else if (may !== "no") unread += 1;
  }
  return { count, unread };
}

/** What a rule could not read when an approval might count: fixed wording, for `Could not read <what>`. */
export const APPROVER_ROLE = "the role of an account that approved";

/** What {@link approvalState} finds: enough approvals, a shortfall, or a role that would decide it. */
export type ApprovalNeed = "met" | "unread" | "missing";

/** Whether `needed` approvals are there. `unread` only when the roles that were not read could make up the rest. */
export function approvalState(have: HeadApprovals, needed: number): ApprovalNeed {
  if (have.count >= needed) return "met";
  return have.count + have.unread >= needed ? "unread" : "missing";
}
