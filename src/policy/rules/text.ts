import { sameAccount } from "../../forge/types.js";
import type { ApprovalRecord, ApprovalSummary, PullRequest } from "../../forge/types.js";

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

/**
 * How many different humans approved exactly `pr`'s head. An approval by a
 * bot, by one of `botLogins`, by the author, of another commit, or one the
 * forge ties to no commit counts for nothing: a review binds to a commit.
 */
export function humanApprovalsAtHead(
  pr: PullRequest,
  approval: ApprovalSummary,
  botLogins: readonly string[],
): number {
  const bots = new Set(botLogins.map((login) => login.toLowerCase()));
  // Each person's latest review decides: a later "changes requested" withdraws an approval.
  const latest = new Map<string, ApprovalRecord>();
  for (const record of approval.approvers) {
    const key = record.approver.id ?? `login:${record.approver.login.toLowerCase()}`;
    const known = latest.get(key);
    if (known === undefined || record.at >= known.at) latest.set(key, record);
  }
  let count = 0;
  for (const { approver, state, commit } of latest.values()) {
    if (state !== "approved" || commit !== pr.headSha) continue;
    if (approver.isBot === true || bots.has(approver.login.toLowerCase())) continue;
    if (!sameAccount(approver, pr.author)) count += 1;
  }
  return count;
}
