/**
 * The comment that accepts a change of the base a merge left out, or that
 * one merge could not be compared. It clears only what it names, of that
 * merge, for as long as the merge is in the pull request. It approves nothing.
 */
import type { Account } from "../../authz/types.js";
import { TransientError } from "../../core/types.js";
import type { NewJob } from "../../core/types.js";
import { RateLimited, isHostError } from "../../forge/types.js";
import type { PullCommit } from "../../forge/types.js";
import { findMarker, formatMarker } from "../../util/markers.js";
import { restAfterTag } from "../../util/tags.js";
import { quotedPath } from "../limits/conflictTries.js";
import {
  BASE_LOSS_ACCEPTED_EFFECT,
  BASE_LOSS_REFUSED_EFFECT,
  BASE_LOSS_TOLD_EFFECT,
  acceptanceOf,
  parseAcceptRest,
  secondPersonSentence,
} from "../gate/lostBase.js";
import type { BaseChange } from "../gate/inputs.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";

import { refuse } from "./commandAct.js";
import type { Act } from "./commandAct.js";
import type { Scope } from "./common.js";
import { markDone } from "./effect.js";
import { postOnce } from "./post.js";

const WRITES = new Set(["admin", "maintain", "write"]);

/** A failure that may pass later. Anything else is an answer, not a retry. */
function retryable(error: unknown): boolean {
  if (error instanceof TransientError || error instanceof RateLimited) return true;
  return isHostError(error, "transient") || isHostError(error, "rate_limited");
}

/**
 * Whether the code host says now that the account can write to the repository.
 * A rate limit or a transient failure is thrown, so the job is tried again.
 * Anything else, and a host that cannot say, is `unread`.
 */
export async function repositoryWrite(
  scope: Scope,
  actor: Account,
): Promise<"yes" | "no" | "unread"> {
  if (actor.id === "" || scope.permissions === undefined) return "unread";
  try {
    const level = await scope.permissions.permissionOf(scope.repo, actor);
    return WRITES.has(level) ? "yes" : "no";
  } catch (error) {
    if (retryable(error)) throw error;
    return "unread";
  }
}

const NO_COMPARISON = "There is no stored comparison of the merges of the base for this commit.";

/** The stored comparison of this head, or the sentence that refuses the command. */
async function comparisonOf(act: Act): Promise<readonly BaseChange[] | string> {
  const scan = (await act.deps.mergeStep.facts.scans(act.pr))["base-changes"];
  if (
    scan === undefined ||
    scan.head !== act.pr.headSha ||
    scan.baseChanges === undefined ||
    scan.outcome === "pending" ||
    scan.outcome === "unreadable" ||
    scan.outcome === "not-scanned"
  ) {
    return NO_COMPARISON;
  }
  return scan.baseChanges;
}

async function commitList(act: Act): Promise<"unreadable" | readonly PullCommit[]> {
  if (act.scope.host.prs.commits === undefined) return "unreadable";
  try {
    return await act.scope.host.prs.commits(act.pr);
  } catch (error) {
    if (retryable(error)) throw error;
    return "unreadable";
  }
}

interface Taken {
  readonly merge: string;
  readonly paths: readonly string[];
  readonly reason: string;
  readonly whole: boolean;
}

/** Every line, against the comparison just read, or the first sentence that refuses. */
async function settle(act: Act, lines: readonly Taken[]): Promise<Taken[] | string> {
  const changes = await comparisonOf(act);
  if (typeof changes === "string") return changes;
  const taken: Taken[] = [];
  for (const line of lines) {
    const answer = acceptanceOf(changes, line);
    if (!answer.ok) return answer.sentence;
    taken.push({ ...line, merge: answer.merge, paths: answer.paths, whole: answer.whole });
  }
  if (!act.scope.settings.lostBaseSecondPerson) return taken;
  const commits = await commitList(act);
  const why = secondPersonSentence({
    actorId: act.actor.id,
    authorId: act.pr.author.id,
    commits:
      commits === "unreadable"
        ? "unreadable"
        : commits.map((commit) => ({ sha: commit.sha, accountIds: commit.accountIds })),
    merges: [...new Set(taken.map((line) => line.merge))],
  });
  return why ?? taken;
}

/** The account as code, so a login notifies nobody. A backtick cannot break the span. */
function accountWords(actor: { readonly id: string; readonly login: string }): string {
  const plain = (value: string): string => value.replaceAll("`", "");
  const id = `\`${plain(actor.id)}\``;
  const login = plain(actor.login).trim();
  return login === "" ? id : `${id} (\`${login}\`)`;
}

/**
 * The lines of one comment that name one merge, as one acceptance.
 * Paths are joined, and a reason is kept once. Two different reasons are
 * both kept. `all` together with paths names the files and the whole merge.
 */
function joined(lines: readonly Taken[]): Taken[] {
  const order: string[] = [];
  const groups = new Map<string, Taken[]>();
  for (const line of lines) {
    const group = groups.get(line.merge);
    if (group === undefined) {
      order.push(line.merge);
      groups.set(line.merge, [line]);
    } else group.push(line);
  }
  return order.map((merge) => {
    const group = groups.get(merge) ?? [];
    const whole = group.some((line) => line.whole);
    const paths: string[] = [];
    for (const line of group) {
      if (line.whole) continue;
      for (const path of line.paths) if (!paths.includes(path)) paths.push(path);
    }
    const reasons: string[] = [];
    for (const line of group) if (!reasons.includes(line.reason)) reasons.push(line.reason);
    return { merge, paths, reason: reasons.join("; "), whole };
  });
}

function toldLine(line: Taken, who: string): string {
  const reason = quotedPath(line.reason);
  const paths = line.paths.map((path) => quotedPath(path)).join(", ");
  if (line.whole && line.paths.length > 0) {
    return `Merge ${line.merge} could not be compared, paths ${paths}. Account ${who} accepted that. Reason: ${reason}.`;
  }
  if (line.whole) {
    return `Merge ${line.merge} could not be compared. Account ${who} accepted that. Reason: ${reason}.`;
  }
  return `Merge ${line.merge}, paths ${paths}. Account ${who} accepted that. Reason: ${reason}.`;
}

/** Says once which merge, paths, reason and account were accepted. Nobody is mentioned. */
async function tell(act: Act, taken: readonly Taken[]): Promise<void> {
  const { deps, ctx, scope, threadKey, comment, actor } = act;
  const namespace = scope.settings.markerNamespace;
  const text = taken.map((line) => toldLine(line, accountWords(actor))).join("\n\n");
  const guarded = guardOutbound(text, {
    origin: "untrusted",
    maxChars: DEFAULT_MAX_COMMENT_CHARS,
    commandTags: Object.values(scope.settings.tags),
  }).text;
  const marker =
    namespace === null ? null : formatMarker(namespace, "base-loss", { comment: comment.id });
  const body = marker === null ? guarded : `${guarded}\n\n${marker}`;
  await postOnce(deps, ctx, scope, {
    threadKey,
    effectKind: BASE_LOSS_TOLD_EFFECT,
    effectKey: comment.id,
    body,
    isThisPost: (posted) => {
      if (namespace === null || marker === null) return posted.body.trim() === body.trim();
      return findMarker(posted.body, namespace, "base-loss")?.fields["comment"] === comment.id;
    },
  });
}

/**
 * Accepts every line of the comment, or none of them.
 *
 * The comparison is read again immediately before anything is recorded: a
 * result that arrived while this job waited is the one that counts.
 */
export async function acceptBaseLoss(
  act: Act,
  again: (act: Act) => Promise<NewJob[]>,
): Promise<NewJob[]> {
  const { scope, comment } = act;
  const tag = scope.settings.tags.acceptBaseLoss;
  const rests = restAfterTag(comment.body, tag);
  const parsed = rests.map((rest) => parseAcceptRest(rest));
  const bad = parsed.find((line) => !line.ok);
  const refuseLine = async (sentence: string): Promise<NewJob[]> => {
    await refuse(act, BASE_LOSS_REFUSED_EFFECT, comment.id, sentence);
    return [];
  };
  if (rests.length === 0 || (bad !== undefined && !bad.ok)) {
    const sentence =
      bad !== undefined && !bad.ok ? bad.sentence : "The command needs a merge commit and a path.";
    return refuseLine(sentence);
  }
  const lines: Taken[] = parsed.flatMap((line) =>
    line.ok
      ? [{ merge: line.merge, paths: line.paths, reason: line.reason, whole: line.whole }]
      : [],
  );
  // Read again at the moment of the write. One read is the record's source.
  const ready = await settle(act, lines);
  if (typeof ready === "string") return refuseLine(ready);
  // One record per merge. A second line of this comment would not be stored:
  // the key is the comment and the merge, and a stored row is not updated.
  const taken = joined(ready);
  for (const line of taken) {
    const files = line.paths;
    await markDone(
      act.deps,
      scope,
      {
        threadKey: act.threadKey,
        kind: BASE_LOSS_ACCEPTED_EFFECT,
        key: `${comment.id}:${line.merge}`,
      },
      {
        by: act.actor.id,
        merge: line.merge,
        paths: line.whole && files.length === 0 ? ["all"] : [...files],
        ...(line.whole ? { whole: true } : {}),
        ...(line.whole && files.length > 0 ? { files: true } : {}),
        reason: line.reason,
        commentId: comment.id,
      },
    );
  }
  await tell(act, taken);
  return again(act);
}
