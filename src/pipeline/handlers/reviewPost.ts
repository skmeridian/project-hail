/**
 * Posting an internal review: the text, and the one guarded write.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { HandlerContext, NewJob } from "../../core/types.js";
import { formatMarker } from "../../util/markers.js";
import type { NoticeContext } from "../notices.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";
import type { Finding } from "../types.js";
import { inlineName } from "../gate/predicateKit.js";
import type { Scope } from "./common.js";
import type { AgentStepDeps, AgentStepSettings } from "./ports.js";
import { postOnce } from "./post.js";
import type { PostResult } from "./post.js";
import { lookAtClearNow, publishReviewCheck, showPassNow } from "./reviewCheck.js";
import { diffHash } from "./reviewedBase.js";
import type { ReviewedBase } from "./reviewedBase.js";
import {
  isSizeFinding,
  isSuperseded,
  nextStageKind,
  ownershipLost,
  stopNotice,
  stopWith,
} from "./shared.js";
import { supersededStop } from "./superseded.js";
import { stepJob } from "./stages.js";

/** The effect kind under which a posted review is recorded: one per thread, head and reviewed diff. */
export const REVIEW_POST_EFFECT = "review-post";

/** The part of a review's base that its post names. */
export type PostedBase = Pick<ReviewedBase, "branch" | "diff" | "branchOnly">;

/** What a posted review says. Summary and findings are model text. */
export interface ReviewPosting {
  readonly headSha: string;
  /** The base the review was made on. One head has one post for each diff that was reviewed. */
  readonly base: PostedBase;
  readonly verdict: "pass" | "changes";
  /** True when the stage is advisory: the verdict is shown and does not block. */
  readonly advisory: boolean;
  readonly summary: string;
  readonly findings: readonly Finding[];
  /** How many earlier reviews of this commit found the change superseded or were asked for again. */
  readonly supersededBefore: number;
  /** The external reviewer a local agent answered for, and which request it was. Absent: the internal review. */
  readonly reviewer?: { readonly id: string; readonly attempt: number };
}

/** The settings a review comment is rendered with. */
export type PostSettings = Pick<AgentStepSettings, "markerNamespace" | "commandTags">;

const MAX_FIELD_CHARS = 2_000;

/** Stands under the heading of a review that an agent run by Hail wrote for an external reviewer. */
export const WRITTEN_BY_OWN_AGENT =
  "Written by an AI agent that Hail runs for this reviewer, not by an outside service.";

/** The first line of a review comment; also how a posted review is found again on a forge without markers. */
export function reviewHeading({
  headSha,
  base,
  supersededBefore,
  reviewer,
}: Pick<ReviewPosting, "headSha" | "base" | "supersededBefore" | "reviewer">): string {
  const commit = headSha.replace(/[^0-9A-Za-z]/gu, "").slice(0, 12);
  if (reviewer !== undefined) {
    const again = reviewer.attempt > 1 ? `, request ${String(reviewer.attempt)}` : "";
    return `**External review of \`${commit}\` by \`${reviewer.id.replaceAll("`", "")}\`${again}**`;
  }
  const against = base.branch === null ? "" : ` against ${inlineName(base.branch)}`;
  return `**${supersededBefore > 0 ? "New review" : "Review"} of \`${commit}\`**${against}`;
}

/**
 * Renders the review comment.
 *
 * Invariants: every piece of model text passes the outbound guard as
 * untrusted (secrets redacted, mentions, markers and command tags defanged,
 * length capped) before it is placed; the headings, the verdict line and the
 * hidden marker are host-written and added after the guard, so model text
 * can neither forge nor break them.
 */
export function renderReview(posting: ReviewPosting, settings: PostSettings): string {
  const guard = (text: string, maxChars = MAX_FIELD_CHARS): string =>
    guardOutbound(text, { origin: "untrusted", maxChars, commandTags: settings.commandTags }).text;
  const oneLine = (text: string): string => guard(text.replace(/\s+/gu, " ").trim(), 300);
  const verdict = posting.verdict === "pass" ? "passed" : "changes requested";
  const lines = [
    `${reviewHeading(posting)}: ${verdict}${posting.advisory ? " (advisory, does not block)" : ""}`,
    ...(posting.reviewer === undefined ? [] : ["", WRITTEN_BY_OWN_AGENT]),
    "",
    guard(posting.summary.trim()),
  ];
  if (posting.findings.length > 0) lines.push("", "Findings:");
  for (const finding of posting.findings) {
    const where =
      finding.file === undefined
        ? ""
        : ` \`${oneLine(finding.file).replaceAll("`", "")}${finding.line === undefined ? "" : `:${String(finding.line)}`}\``;
    lines.push(
      "",
      `- **${finding.severity}** ${finding.id.replace(/[^0-9A-Za-z_-]/gu, "")}${where}: ${oneLine(finding.title)}`,
      "",
      guard(finding.body.trim())
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
    );
  }
  const body = guardOutbound(lines.join("\n"), {
    origin: "host",
    maxChars: DEFAULT_MAX_COMMENT_CHARS,
    commandTags: settings.commandTags,
  }).text;
  const marker = reviewMarker(posting, settings);
  return marker === null ? body : `${body}\n\n${marker}`;
}

/**
 * Names one post: the head, the diff that was reviewed there, with its branch when the review is about that or follows
 * a "superseded" or a person's request for another review, and which review it is after one.
 */
function postId({
  headSha,
  base,
  supersededBefore,
}: Pick<ReviewPosting, "headSha" | "base" | "supersededBefore">): Readonly<
  Record<string, string>
> & {
  readonly head: string;
} {
  // After a "superseded" each branch gets a review of its own, also when both have the same diff.
  const ownBranch = base.branchOnly === true || supersededBefore > 0;
  const branch = ownBranch ? `-${diffHash(base.branch ?? "").slice(0, 8)}` : "";
  return {
    head: headSha,
    diff: `${(base.diff ?? "").slice(0, 16)}${branch}`,
    ...(supersededBefore > 0 ? { after: String(supersededBefore) } : {}),
  };
}

function reviewMarker(posting: ReviewPosting, settings: PostSettings): string | null {
  const { headSha: head, reviewer } = posting;
  if (settings.markerNamespace === null) return null;
  return reviewer === undefined
    ? formatMarker(settings.markerNamespace, "review", postId(posting))
    : formatMarker(settings.markerNamespace, "external-review", {
        reviewer: reviewer.id,
        head,
        attempt: String(reviewer.attempt),
      });
}

/**
 * Text by which a posted review is recognised among the bot's own comments:
 * its hidden marker, or its heading on a forge without markers. The internal
 * review and each external one of the same commit differ.
 */
export function reviewNeedle(posting: ReviewPosting, settings: PostSettings): string {
  return reviewMarker(posting, settings) ?? reviewHeading(posting);
}

/** What the review handler knows about the job it runs for. */
export interface Scene {
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly settings: AgentStepSettings;
}

/**
 * Posts the review of one head and diff, once, through the kit's `postOnce`.
 *
 * Invariants (`postOnce` holds them; this names the post):
 * - Consent is read again immediately before the post.
 * - The effect ledger, keyed by thread, head and diff (and apart for the
 *   review that follows one that found the change superseded) and fenced by the job's
 *   lease and the ownership epoch, decides whether the write runs; a
 *   repeated job posts nothing.
 * - An earlier attempt whose outcome is unknown is settled by reading the
 *   comments back: only a comment by the bot's own account id that carries
 *   this post's marker (or heading) counts. Nothing is posted again blind.
 * - In shadow mode the comment is held back and the effect is recorded
 *   flagged `shadow`, which never stands for a real post: the review is
 *   posted for real once the repository goes live.
 */
export function postReview(
  deps: AgentStepDeps,
  scene: Scene,
  posting: ReviewPosting,
): Promise<PostResult> {
  const { settings } = scene;
  const needle = reviewNeedle(posting, settings);
  const id = postId(posting);
  return postOnce(deps.kit, scene.ctx, scene.scope, {
    threadKey: scene.threadKey,
    effectKind: REVIEW_POST_EFFECT,
    effectKey: Object.values(id).join(":"),
    head: id.head,
    body: renderReview(posting, settings),
    isThisPost: (comment) => comment.body.includes(needle),
  });
}

/**
 * Publishes a verdict and routes the thread onward.
 *
 * Invariants:
 * - Consent is read again immediately before the post; without it nothing is
 *   posted and nothing is queued. When the repository is no longer this
 *   installation's, nothing is posted and the job comes back later (paused).
 * - The review is posted through the effect ledger, at most once per head and diff.
 * - A size finding is never handed to the fixer. When only size findings
 *   block, a human is told once instead.
 * - While a finding says the change is superseded, nothing goes to the fixer,
 *   whatever else was found: a person decides first.
 * - An advisory verdict is posted and then routed as a pass, unless the
 *   repository asks for advisory findings to be fixed.
 */
export async function publish(
  deps: AgentStepDeps,
  scene: Scene,
  on: Pick<ReviewPosting, "headSha" | "base">,
  verdict: "pass" | "changes",
  summary: string,
  findings: readonly Finding[],
  supersededBefore: number,
): Promise<OutcomeWithFollowUps> {
  const { threadKey, settings } = scene;
  const { headSha } = on;
  const advisory = settings.stages.internal === "advisory";
  const posted = await postReview(deps, scene, {
    ...{ ...on, verdict, advisory, summary, findings, supersededBefore },
  });
  // The verdict is recorded: the job that comes back only posts it and routes on.
  if (posted === "not-owned") throw ownershipLost();
  if (posted === "no-consent") {
    return {
      kind: "ignored",
      reason: posted,
      summary: "the review was not posted (no-consent); nothing was queued",
    };
  }
  if (verdict === "changes") {
    // The gate shows a pass. This verdict may go to the fixer without it, and an earlier pass must not stand.
    const shown = { threadKey, head: headSha, state: "failure" } as const;
    await publishReviewCheck(deps.kit, scene.ctx, scene.scope, shown);
  }
  const onward = stepJob(nextStageKind("internal", settings.stages), threadKey, headSha);
  // The gate comes only after an advisory external review, which may itself wait for this check.
  const showPass =
    settings.stages.external === "advisory" ? showPassNow(scene.scope.settings, threadKey) : [];
  const done = (reason: string, next: NewJob): OutcomeWithFollowUps => ({
    kind: "done",
    reason,
    summary: `review of ${headSha.slice(0, 12)}: ${verdict}${advisory ? " (advisory)" : ""}`,
    followUps: [
      next,
      ...(verdict === "changes"
        ? lookAtClearNow(scene.scope.settings, threadKey, headSha)
        : showPass),
    ],
  });
  const routed = afterVerdict(settings, verdict, findings);
  if (routed.next === "onward") return done(routed.reason, onward);
  if (routed.next === "fix") return done(routed.reason, stepJob("run.fixer", threadKey, headSha));
  const at = { threadKey, head: headSha, retryTag: settings.retryTag };
  return personStop(routed.next, at, findings, scene.scope.settings.tags.review);
}

/** The one notice of a verdict that only a person can settle. */
export function personStop(
  next: "size" | "superseded",
  at: NoticeContext,
  findings: readonly Finding[],
  reviewTag: string,
): OutcomeWithFollowUps {
  return next === "size" ? sizeStop(at, findings) : supersededStop(at, reviewTag);
}

/** Where a verdict sends the thread: past the review, to the fixer, or to a person. Pure. */
export function afterVerdict(
  settings: Pick<AgentStepSettings, "stages">,
  verdict: "pass" | "changes",
  findings: readonly Finding[],
): { readonly next: "onward" | "fix" | "size" | "superseded"; readonly reason: string } {
  if (verdict === "pass") return { next: "onward", reason: "review-pass" };
  const advisory = settings.stages.internal === "advisory";
  const superseded = findings.some(isSuperseded);
  const fixable =
    !superseded &&
    findings.some((finding) => finding.severity !== "MINOR" && !isSizeFinding(finding));
  if (advisory && (settings.stages.advisoryFindings === "post-only" || !fixable)) {
    return { next: "onward", reason: "review-advisory" };
  }
  if (superseded) return { next: "superseded", reason: "change-superseded" };
  return fixable
    ? { next: "fix", reason: "review-changes" }
    : { next: "size", reason: "size-limit" };
}

/** The stop when nothing but the size of the change blocks. */
export function sizeStop(at: NoticeContext, findings: readonly Finding[]): OutcomeWithFollowUps {
  const blocking = findings.filter((finding) => finding.severity !== "MINOR");
  const notice = stopNotice(
    "gate-blocked",
    at,
    {
      reason: "size-limit",
      what: "The review found the change too large and nothing else to fix.",
      why: `${String(blocking.length)} size finding(s) block this pull request; an agent cannot make a change smaller.`,
    },
    ["Split the change into smaller pull requests, or have a maintainer raise the limit."],
  );
  return stopWith(notice, "only size findings block; a human decides");
}
