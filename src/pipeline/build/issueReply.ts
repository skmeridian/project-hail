/** Issue commands and the pure ruling over replies to a stored build question. */
import { createHash } from "node:crypto";

import { unixLines } from "../../core/buildItems.js";
import { scanProse, surelyBegins } from "../../util/tags.js";
import type { AccountRole, Read } from "./facts.js";
import { maintains } from "./facts.js";

export type IssueCommand =
  | { readonly kind: "approve"; readonly plan: number | null }
  | { readonly kind: "answer"; readonly text: string };

function begins(line: string, tag: string): boolean {
  const value = line.trimStart();
  return (
    value.startsWith(tag) && (value.length === tag.length || /\s/u.test(value[tag.length] ?? ""))
  );
}

function isCommandLine(
  line: string,
  tags: { readonly approve: string; readonly answer: string },
): boolean {
  const raw = line.trimStart();
  if (begins(raw, tags.approve)) {
    const rest = raw.slice(tags.approve.length).trim();
    return (
      rest === "" ||
      (/^(?:[1-9][0-9]{0,5})(?:\s*\.)?$/u.test(rest) &&
        Number(rest.replace(/\.$/u, "").trim()) <= 100_000)
    );
  }
  if (!begins(raw, tags.answer)) return false;
  const answer = raw.slice(tags.answer.length).trim();
  return answer !== "" && answer.length <= 20_000;
}

/** Commands are found by the shared Markdown scanner; answer text ends at the next command. */
export function issueCommands(
  text: string,
  tags: { readonly approve: string; readonly answer: string },
): readonly IssueCommand[] {
  const lines = scanProse(text).filter(surelyBegins);
  const commands: IssueCommand[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line.inert) continue;
    const raw = line.text.trimStart();
    if (begins(raw, tags.approve)) {
      const rest = raw.slice(tags.approve.length).trim();
      if (rest === "") commands.push({ kind: "approve", plan: null });
      else if (/^(?:[1-9][0-9]{0,5})(?:\s*\.)?$/u.test(rest)) {
        const plan = Number(rest.replace(/\.$/u, "").trim());
        if (plan <= 100_000) commands.push({ kind: "approve", plan });
      }
      continue;
    }
    if (!begins(raw, tags.answer)) continue;
    const parts = [raw.slice(tags.answer.length).trimStart()];
    let end = index + 1;
    while (end < lines.length) {
      const next = lines[end];
      if (next === undefined) break;
      if (!next.inert && isCommandLine(next.text, tags)) break;
      parts.push(next.text);
      end += 1;
    }
    const answer = parts.join("\n").trim();
    if (answer !== "" && answer.length <= 20_000) commands.push({ kind: "answer", text: answer });
    index = end - 1;
  }
  return commands;
}

export interface ReplyComment {
  readonly id: string;
  readonly authorId: string | null;
  readonly edited: boolean;
  readonly editorId: string | null;
  readonly createdAt: string;
  readonly text: string;
  readonly truncated: boolean;
}

export interface JudgeRepliesInput {
  readonly comments: Read<readonly ReplyComment[]>;
  readonly roles: ReadonlyMap<string, Read<AccountRole>>;
  readonly hailAccountIds: readonly string[];
  readonly question: { readonly commentId: string; readonly at: string } | null;
  readonly planNumber: number;
  readonly reason: string;
  readonly textDigestMatches: Read<boolean>;
  readonly tags: { readonly approve: string; readonly answer: string };
}

export type ReplyRuling =
  | { readonly kind: "none" }
  | { readonly kind: "unread" }
  | {
      readonly kind: "approved";
      readonly commentId: string;
      readonly textDigest: string;
      readonly accountId: string;
    }
  | {
      readonly kind: "answered";
      readonly commentId: string;
      readonly textDigest: string;
      readonly accountId: string;
      readonly text: string;
    }
  | {
      readonly kind: "say";
      readonly code: "build-approve-number" | "build-approve-question" | "build-approve-nothing";
      readonly commentId: string;
    };

function numericId(id: string): bigint | null {
  return /^[0-9]+$/u.test(id) ? BigInt(id) : null;
}

function newer(
  comment: ReplyComment,
  question: NonNullable<JudgeRepliesInput["question"]>,
): boolean | null {
  const commentAt = Date.parse(comment.createdAt);
  const questionAt = Date.parse(question.at);
  if (!Number.isFinite(commentAt) || !Number.isFinite(questionAt)) return null;
  if (Math.floor(commentAt / 1000) !== Math.floor(questionAt / 1000)) return commentAt > questionAt;
  const left = numericId(comment.id);
  const right = numericId(question.commentId);
  return left !== null && right !== null ? left > right : null;
}

function role(map: JudgeRepliesInput["roles"], id: string): Read<AccountRole> {
  return map.get(id) ?? { ok: false };
}

function textDigest(text: string): string {
  return createHash("sha256").update(unixLines(text), "utf8").digest("hex");
}

/** Reasons of a question that `approve` answers. */
export const APPROVAL_REASONS: ReadonlySet<string> = new Set([
  "build-plan-approval",
  "build-split-approval",
  "build-split-proposed",
  "build-needs-approval",
]);
/** Reasons of a question that needs words. */
export const QUESTION_REASONS: ReadonlySet<string> = new Set([
  "build-question",
  "build-plan-unclear",
  "build-part-too-big",
]);

/** Newest trusted command wins; missing facts about a possible command remain unread. */
export function judgeReplies(input: JudgeRepliesInput): ReplyRuling {
  if (input.question === null) return { kind: "none" };
  if (!input.comments.ok) return { kind: "unread" };
  const candidates: { comment: ReplyComment; command: IssueCommand }[] = [];
  for (const comment of input.comments.value) {
    const commands = issueCommands(comment.text, input.tags);
    if (commands.length === 0) continue;
    // Only what came after the question counts, so only that can be missing.
    const after = newer(comment, input.question);
    if (after === null) return { kind: "unread" };
    if (!after) continue;
    if (comment.authorId === null) return { kind: "unread" };
    if (input.hailAccountIds.includes(comment.authorId)) continue;
    const author = role(input.roles, comment.authorId);
    if (!author.ok) return { kind: "unread" };
    if (!maintains(author.value)) continue;
    if (comment.edited) {
      if (comment.editorId === null) return { kind: "unread" };
      const editor = role(input.roles, comment.editorId);
      if (!editor.ok) return { kind: "unread" };
      if (!maintains(editor.value)) continue;
    }
    if (comment.truncated) return { kind: "unread" };
    const last = commands[commands.length - 1];
    if (last !== undefined) candidates.push({ comment, command: last });
  }
  candidates.sort((a, b) => {
    const time = Date.parse(a.comment.createdAt) - Date.parse(b.comment.createdAt);
    if (
      Math.floor(Date.parse(a.comment.createdAt) / 1000) !==
      Math.floor(Date.parse(b.comment.createdAt) / 1000)
    )
      return time;
    const left = numericId(a.comment.id);
    const right = numericId(b.comment.id);
    return left !== null && right !== null ? (left < right ? -1 : left > right ? 1 : 0) : 0;
  });
  const chosen = candidates[candidates.length - 1];
  if (chosen === undefined) return { kind: "none" };
  const { comment, command } = chosen;
  const digest = textDigest(comment.text);
  if (command.kind === "answer")
    return {
      kind: "answered",
      commentId: comment.id,
      textDigest: digest,
      accountId: comment.authorId ?? "",
      text: command.text,
    };
  if (!input.textDigestMatches.ok) return { kind: "unread" };
  if (!input.textDigestMatches.value) return { kind: "none" };
  if (QUESTION_REASONS.has(input.reason))
    return { kind: "say", code: "build-approve-question", commentId: comment.id };
  if (!APPROVAL_REASONS.has(input.reason))
    return { kind: "say", code: "build-approve-nothing", commentId: comment.id };
  if (
    (command.plan === null && input.planNumber !== 1) ||
    (command.plan !== null && command.plan !== input.planNumber)
  )
    return { kind: "say", code: "build-approve-number", commentId: comment.id };
  return {
    kind: "approved",
    commentId: comment.id,
    textDigest: digest,
    accountId: comment.authorId ?? "",
  };
}
