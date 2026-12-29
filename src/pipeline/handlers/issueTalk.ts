/** What Hail writes on an issue, once each, and what the replies to its question come to. */
import type { BuildItem, BuildItemState } from "../../core/buildItems.js";
import type { HandlerContext } from "../../core/types.js";
import type { Comment, IssueCommentView, IssueView, PullRequest } from "../../forge/types.js";
import { isHostError, threadKeyFor } from "../../forge/types.js";
import { findMarker, formatMarker } from "../../util/markers.js";
import type { AccountRole, Read } from "../build/facts.js";
import { issueReplyText, renderIssueNotice } from "../build/issueNoticeText.js";
import { issueCommands, judgeReplies, replyDigest } from "../build/issueReply.js";
import type { ReplyComment, ReplyRuling } from "../build/issueReply.js";
import { MENTION_LEAD } from "../notices.js";
import type { PlanAnswer } from "../types.js";
import type { BuildReading, BuildScope } from "./buildFacts.js";
import { ownershipLost } from "./common.js";
import type { ToldChange } from "../consent/ownBuild.js";
import type { ForeignChange } from "./followPull.js";
import type { HandlerDeps } from "./deps.js";
import { effect, EffectUnsettledError, markDone, SHADOW_FLAG } from "./effect.js";
import { requireAbsent } from "./postAbsent.js";
import { mentionsOf } from "./postNotice.js";

/** A notice on an issue: once per reason, round and plan. */
export const ISSUE_NOTICE_EFFECT = "issue.notice";
/** The short reply to a comment whose command does not fit: once per comment. */
export const ISSUE_REPLY_EFFECT = "issue.reply";

/** Where a comment stands. */
export interface PostedComment {
  readonly id: string;
  readonly at: string;
}

/** A person has to do something, so the people of the configuration are named. */
const waitsForPerson = (state: BuildItemState): boolean =>
  state === "question" || state === "stopped";

/** That somebody else changed the branch of Hail's pull request: once per head, on the pull request. */
export const BUILD_PULL_CHANGED_EFFECT = "build.pull-changed";

interface IssuePost {
  /** The pull request of the build instead of the issue. */
  readonly pull?: number;
  readonly kind:
    typeof ISSUE_NOTICE_EFFECT | typeof ISSUE_REPLY_EFFECT | typeof BUILD_PULL_CHANGED_EFFECT;
  /** Names the post in the ledger, and in the marker where the host keeps one. */
  readonly key: string;
  readonly text: string;
}

/**
 * Posts one comment on the issue at most once, and says where it stands. Null
 * when the issue takes no comment (it is gone, locked or read-only): nothing
 * can be said there, and trying again would not help.
 *
 * Invariants, as for a comment on a pull request (`postOnce`):
 * - The write is fenced by the job's lease and the ownership epoch.
 * - After an unknown outcome the comments are read back, and only one by
 *   Hail's own account id with this marker, or this exact text, is proof.
 *
 * Whether the label is still there is not asked: a stop is also told when the
 * label is what went.
 */
async function postOnIssue(
  scope: BuildScope,
  ctx: HandlerContext,
  { pull, kind, key, text }: IssuePost,
): Promise<PostedComment | null> {
  const { deps, host, repo, settings } = scope;
  const target =
    pull === undefined
      ? { kind: "issue" as const, repo, number: scope.key.issue }
      : { kind: "pr" as const, repo, number: pull };
  const namespace = settings.markerNamespace;
  const name = kind.replace(".", "-");
  const body = namespace === null ? text : `${text}\n\n${formatMarker(namespace, name, { key })}`;
  const own = new Set(deps.self(repo.forgeId).accountIds.filter((id) => id !== ""));
  const isThis = (comment: Comment): boolean =>
    namespace === null
      ? comment.body.replace(/\r\n?/gu, "\n").trim() === body.trim()
      : findMarker(comment.body, namespace, name)?.fields["key"] === key;
  const placeOf = (comment: Comment): PostedComment => ({ id: comment.id, at: comment.createdAt });
  const find = async (): Promise<{ readonly own: Comment | null; readonly unnamed: boolean }> => {
    const found = (await host.comments.list(target)).filter(isThis);
    return {
      own: found.find(({ author }) => author.id !== undefined && own.has(author.id)) ?? null,
      unnamed: found.some(({ author }) => author.id === undefined || author.id === ""),
    };
  };
  const effectKey = { threadKey: ctx.job.threadKey, kind, key, text: body };
  try {
    const result = await effect(
      deps,
      ctx,
      scope,
      effectKey,
      () => host.comments.post(target, body),
      async () => {
        const { own: mine, unnamed } = await find();
        if (mine !== null) return { happened: true, value: mine };
        await requireAbsent(deps, effectKey);
        if (unnamed) throw new EffectUnsettledError(kind);
        return { happened: false };
      },
    );
    if (result.status === "not-owned") throw ownershipLost();
    if (result.status === "shadowed") return null;
    if (result.status === "done") return placeOf(result.value);
    const mine = (await find()).own;
    // A person deleted it. It is not posted again.
    return mine === null ? null : placeOf(mine);
  } catch (error) {
    if (!isHostError(error) || !["not_found", "forbidden", "validation"].includes(error.kind))
      throw error;
    ctx.log.event("build.notice-refused", { issue: scope.key.issue, error: error.kind });
    return null;
  }
}

/** Says a stored reason on the issue, once per round and plan, and once more after each approval that did not settle it. */
export function sayOnIssue(
  scope: BuildScope,
  ctx: HandlerContext,
  row: BuildItem,
  reason: string,
): Promise<PostedComment | null> {
  const ruling = row.ruling as Parameters<typeof renderIssueNotice>[0]["ruling"];
  const text = renderIssueNotice({
    ...{ reason, state: row.state, planNumber: row.planNumber, ruling },
    // Stored by `land` from an answer that passed the schema.
    plan: row.plan as PlanAnswer | null,
    ...{ tags: scope.build.tags, labelName: scope.build.label },
    ...{ parentIssue: row.parentIssue, resultFacts: row.resultFacts },
    ...{ pullNumber: row.pullNumber, branch: row.branch },
    ...(reason === "build-split-created"
      ? { partIssues: row.parts.filter((part) => part.round === row.round) }
      : {}),
  });
  // A question that an approval led to is a new one: only what is written after it counts.
  const { askedAfter } = (row.ruling ?? {}) as { readonly askedAfter?: string };
  const again = askedAfter === undefined ? "" : `:a${askedAfter}`;
  const people = waitsForPerson(row.state) ? mentionsOf(scope) : [];
  return postOnIssue(scope, ctx, {
    kind: ISSUE_NOTICE_EFFECT,
    key: `${reason}:r${String(row.round)}:p${String(row.planNumber)}${again}`,
    text: people.length === 0 ? text : `${text}\n\n${MENTION_LEAD}${people.join(", ")}`,
  });
}

/** When that was said, by the code host: thread of the pull request, key the head, detail `{ at }`. */
export const BUILD_PULL_TOLD_EFFECT = "build.pull-told";

/** The changes by others that {@link sayChanged} named on a pull request. */
export async function toldChanges(
  effects: Pick<HandlerDeps["effects"], "list">,
  threadKey: string,
): Promise<ToldChange[]> {
  return (await effects.list(BUILD_PULL_TOLD_EFFECT, { threadKey })).flatMap((row) => {
    const at = row.detail?.["at"];
    const counts = row.state === "confirmed" && row.head !== null && typeof at === "string";
    return counts && row.detail?.[SHADOW_FLAG] !== true ? [{ head: row.head ?? "", at }] : [];
  });
}

/** The account behind a change, as text that mentions nobody. The name only helps a person; the id is the fact. */
async function accountName({ host, repo }: BuildScope, id: string): Promise<string> {
  const account = await host.identity.account?.(id, repo).catch(() => null);
  const login = (account?.login ?? "").replace(/[^\w.[\]-]/gu, "").slice(0, 80);
  return `The account is ${login === "" ? "one whose name Hail could not read" : `\`${login}\``} (id \`${id.replace(/[^\w=-]/gu, "")}\`)`;
}

/**
 * Says on the pull request, once per head, that its branch was changed by
 * somebody whose word does not count, and what a person can do. Hail does
 * nothing on it until then, so nothing else would say it.
 */
export async function sayChanged(
  scope: BuildScope,
  ctx: HandlerContext,
  { ref }: PullRequest,
  { head: headSha, by, detail }: ForeignChange,
): Promise<void> {
  const { consent } = scope.settings;
  const how =
    consent.mode === "label"
      ? `take the label \`${consent.label}\` off and set it again`
      : consent.mode === "command"
        ? `write \`${consent.on}\``
        : null;
  const people = mentionsOf(scope);
  const who = by === null ? "The code host names nobody for it" : await accountName(scope, by);
  const text = [
    `Hail stopped working on this pull request at ${headSha.slice(0, 12)}: ${detail}. ${who}.`,
    how === null
      ? "Undo that change, or close this pull request and set the label on the issue again."
      : `Look at the change first. If it is good, ${how}. That needs a person who may opt pull requests in, and it covers the branch up to that commit.`,
    ...(people.length === 0 ? [] : [`${MENTION_LEAD}${people.join(", ")}`]),
  ].join("\n\n");
  const said = await postOnIssue(scope, ctx, {
    ...{ pull: ref.number, kind: BUILD_PULL_CHANGED_EFFECT, key: headSha, text },
  });
  if (said === null) return;
  // Only an opt-in after this comment covers the change, so its time is kept.
  const threadKey = threadKeyFor(ref, scope.deps.forges.defaultForgeId);
  const key = { threadKey, kind: BUILD_PULL_TOLD_EFFECT, key: headSha, head: headSha };
  const probe = () => Promise.resolve({ happened: true as const, value: undefined });
  await markDone(scope.deps, scope, key, { at: said.at }, probe);
}

/** One reply to a comment whose command does not fit. A repeated look posts nothing more. */
export async function answerReply(
  scope: BuildScope,
  ctx: HandlerContext,
  { code, commentId }: Extract<ReplyRuling, { readonly kind: "say" }>,
  planNumber: number,
): Promise<void> {
  const { tags } = scope.build;
  const text = issueReplyText(code, { planNumber, tags });
  await postOnIssue(scope, ctx, { kind: ISSUE_REPLY_EFFECT, key: commentId, text });
}

/** A deleted account is an answer: it has no role. Only a failed read is null. */
const accountOf = (id: IssueCommentView["authorId"]): string | null =>
  id.known ? (id.value ?? "") : null;

/** The words of one comment as they were read. Null: there is no such comment, or it was not read. */
export function commentDigest({ read }: Pick<BuildReading, "read">, id: string | null) {
  const comments = read?.kind === "issue" ? read.issue.comments : [];
  const text = comments.find((comment) => comment.id === id)?.text;
  return text?.known === true ? replyDigest(text.value.value) : null;
}

function replyOf(comment: IssueCommentView): ReplyComment | null {
  const { id, text, createdAt, edited } = comment;
  if (!text.known || !createdAt.known) return null;
  const unedited = edited.known && !edited.value;
  return {
    ...{ id, authorId: accountOf(comment.authorId), createdAt: createdAt.value },
    ...{ edited: !unedited, text: text.value.value, truncated: text.value.truncated },
    editorId: unedited || !edited.known ? null : accountOf(comment.editorId),
    minimized: comment.minimized.known ? comment.minimized.value : null,
  };
}

/** What the comments after Hail's question come to. Roles are read only for comments with a command. */
export async function readReplies(
  scope: BuildScope,
  view: IssueView,
  row: BuildItem,
  roleOf: (accountId: string) => Promise<Read<AccountRole>>,
  textDigest: Read<string>,
): Promise<ReplyRuling> {
  const { questionCommentId, questionAt, reason, planNumber, textHash } = row;
  if (questionCommentId === null || questionAt === null || reason === null) return { kind: "none" };
  const { tags } = scope.build;
  const read = view.comments.map(replyOf);
  const comments = read.filter((comment) => comment !== null);
  const whole =
    comments.length === read.length && view.commentsNext.known && view.commentsNext.value === null;
  const roles = new Map<string, Read<AccountRole>>([
    ["", { ok: true, value: { accountId: "", role: "none" } }],
  ]);
  for (const { authorId, editorId, text } of comments) {
    if (issueCommands(text, tags).length === 0) continue;
    for (const id of [authorId, editorId]) {
      if (id !== null && !roles.has(id)) roles.set(id, await roleOf(id));
    }
  }
  return judgeReplies({
    comments: whole ? { ok: true, value: comments } : { ok: false },
    ...{ roles, planNumber, reason, tags },
    hailAccountIds: scope.deps.self(scope.repo.forgeId).accountIds.filter((id) => id !== ""),
    question: { commentId: questionCommentId, at: questionAt.toISOString() },
    textDigestMatches: textDigest.ok
      ? { ok: true, value: textDigest.value === textHash }
      : { ok: false },
  });
}
