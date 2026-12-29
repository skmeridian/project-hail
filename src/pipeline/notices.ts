import { formatMarker } from "../util/markers.js";
import { guardOutbound } from "./outboundGuard.js";
import { defangTags } from "../util/tags.js";
import type { Blocker, Notice, NoticeKind } from "./types.js";

/** What a `run.notice` job names to ask for the reminder of a hold. It announces no stop, so it is no notice kind. */
export const HOLD_REMINDER = "hold-reminder";

/** Notice kinds that only inform. Every other kind is a stop and must say what a human can do. */
export const INFORMATIONAL_NOTICES: readonly NoticeKind[] = [
  "budget-warning",
  "limit-warning",
  "merged",
  "resumed",
  "work-lost",
  "step-waiting",
];

/**
 * Notice kinds that are kept once per step. Each failed job is a stop of its
 * own. Every other kind reports a condition of the pull request (a limit, a
 * budget, the configuration), which is told once however many steps meet it.
 */
export const STEP_NOTICES: readonly NoticeKind[] = ["job-failed"];

const STEP_RE = /^[a-z][a-z0-9.-]{0,63}$/u;

const REASON_RE = /^[a-z][a-z0-9-]{0,63}$/u;

/** The fields of a notice before validation. */
export interface NoticeInput {
  readonly kind: NoticeKind;
  readonly threadKey: string;
  readonly head: string;
  readonly reason: string;
  /** The step that stopped. Kept only for a kind in {@link STEP_NOTICES}, and only when it is a valid step name. */
  readonly step?: string;
  readonly what: string;
  readonly why: string;
  readonly actions?: readonly string[];
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/**
 * Builds a notice.
 *
 * Invariants: the reason is a stable lowercase code (it is part of the
 * idempotency key); `what`, `why` and each action are single lines; and a
 * stop always tells a human what they can do.
 *
 * @throws {TypeError} if the reason is not a lowercase code, a text is
 * empty, or a stop has no action. A malformed notice is a programming error
 * and must not reach a pull request.
 */
export function buildNotice(input: NoticeInput): Notice {
  if (!REASON_RE.test(input.reason)) {
    throw new TypeError(`invalid notice reason ${JSON.stringify(input.reason)}`);
  }
  const what = oneLine(input.what);
  const why = oneLine(input.why);
  const actions = (input.actions ?? []).map(oneLine).filter((action) => action !== "");
  if (what === "" || why === "") throw new TypeError("a notice needs both what and why");
  if (actions.length === 0 && !INFORMATIONAL_NOTICES.includes(input.kind)) {
    throw new TypeError(`a ${input.kind} notice must say what a human can do`);
  }
  return {
    kind: input.kind,
    threadKey: input.threadKey,
    head: input.head,
    reason: input.reason,
    ...(input.step !== undefined && STEP_NOTICES.includes(input.kind) && STEP_RE.test(input.step)
      ? { step: input.step }
      : {}),
    what,
    why,
    actions,
  };
}

/**
 * The idempotency key of a notice within its thread: `(kind, reason, head)`,
 * and the step where the notice has one.
 *
 * Invariant: a repeated or duplicated job computes the same key and so
 * cannot post the notice again; a new head computes a new key and can. The
 * text of the notice is not part of the key, except a no-change notice, whose
 * key also names the findings the text names in full: the same set posts
 * once, and a different set at the same head posts too. A trusted `retry`
 * command clears the key for the current head, which is the only way the
 * same notice is posted twice for one head.
 */
export function noticeKey(
  notice: Pick<Notice, "kind" | "reason" | "head" | "step" | "distinguish">,
): string {
  const step = notice.step === undefined ? "" : `${notice.step}:`;
  const mark = notice.distinguish === undefined ? "" : `:${notice.distinguish}`;
  return `${notice.kind}:${step}${notice.reason}:${notice.head}${mark}`;
}

/** How a notice is rendered. */
export interface NoticeRenderOptions {
  /** Every command tag in force. No rendered line may issue one. */
  readonly commandTags: readonly string[];
  /** Hidden-marker namespace, or null where the forge strips or shows HTML comments. */
  readonly markerNamespace: string | null;
  /** Longest `what`, `why` or action posted, in characters. Defaults to {@link MAX_NOTICE_FIELD_CHARS}. */
  readonly maxFieldChars?: number;
  /**
   * Mentions to add, already in the code host's own syntax. From the
   * operator's configuration only, never from a pull request: they are the
   * one text that is not defanged.
   */
  readonly mentions?: readonly string[];
}

/** How the line that mentions people opens. No field of a notice can open a line of its own. */
export const MENTION_LEAD = "Needs an answer from: ";

/** Default cap for one field of a notice. A notice is read at a glance or not at all. */
export const MAX_NOTICE_FIELD_CHARS = 1_000;

const HEADINGS: Readonly<Record<NoticeKind, string>> = {
  "gate-blocked": "Merge blocked",
  "review-unusable": "Review did not produce a result",
  "fix-failed": "Fix run failed",
  "fix-rejected": "Fix not accepted",
  "conflict-unresolved": "Conflict needs a human",
  "external-review-stalled": "External review stalled",
  "budget-warning": "Budget warning",
  "budget-exhausted": "Budget exhausted",
  "limit-warning": "Over a size limit that only warns",
  "limit-reached": "Stopped at a limit",
  "limit-parked": "Parked at a limit",
  "runner-unavailable": "No agent runner available",
  "runner-paused": "Waiting: agent paused",
  "approval-needed": "Waiting for an approval",
  "config-invalid": "Configuration invalid",
  "job-failed": "Job failed",
  "wait-expired": "Waiting ended without an answer",
  "work-lost": "Work on this pull request was lost",
  merged: "Merged",
  resumed: "Work resumed",
  "step-waiting": "A step waits for a worker",
};

/**
 * Renders a notice as the comment the host posts.
 *
 * Invariants:
 * - Every field of the notice passes the outbound guard as untrusted text.
 *   A notice is built by host code, but its `why` routinely carries what a
 *   failing step reported (an error detail, a model's sentence), so no field
 *   is taken on trust: secrets are redacted, hidden-marker delimiters and
 *   mentions are defanged, and each field is capped. Only the heading, the
 *   layout and the marker below are host text.
 * - No line of the result opens with a command tag, so a notice can never
 *   restart the loop it reports on. Hints such as a retry tag are written
 *   inline in backticks by the caller.
 * - The hidden marker, where the forge keeps one, is a human-visible mirror
 *   of the idempotency key, written by the host after the guard so no field
 *   can forge or break it. The key itself lives in the effect store.
 *
 * Uses `\n` line endings.
 */
export function renderNotice(notice: Notice, options: NoticeRenderOptions): string {
  const guard = (text: string): string =>
    guardOutbound(text.replace(/\s+/gu, " ").trim(), {
      origin: "untrusted",
      maxChars: options.maxFieldChars ?? MAX_NOTICE_FIELD_CHARS,
      commandTags: options.commandTags,
    }).text.replace(/\s*\n\s*/gu, " ");
  const lines = [
    `**${HEADINGS[notice.kind]}** at \`${notice.head.replace(/[^0-9A-Za-z]/gu, "").slice(0, 12)}\``,
    "",
    `- What: ${guard(notice.what)}`,
    `- Why: ${guard(notice.why)}`,
  ];
  if (notice.actions.length > 0) {
    lines.push("", "What you can do:", ...notice.actions.map((action) => `- ${guard(action)}`));
  }
  const guarded = defangTags(lines.join("\n"), options.commandTags);
  const mentions = options.mentions ?? [];
  const body =
    mentions.length === 0 ? guarded : `${guarded}\n\n${MENTION_LEAD}${mentions.join(", ")}`;
  if (options.markerNamespace === null) return body;
  const marker = formatMarker(options.markerNamespace, "notice", {
    kind: notice.kind,
    reason: notice.reason,
    head: notice.head,
    ...(notice.step === undefined ? {} : { step: notice.step }),
  });
  return `${body}\n\n${marker}`;
}

/** Formats a command tag for use inside a notice sentence: in backticks, so it is never read as a command. */
export function tagHint(tag: string): string {
  return `\`${tag.replaceAll("`", "")}\``;
}

/** What is common to the notice builders below. */
export interface NoticeContext {
  readonly threadKey: string;
  readonly head: string;
  /** The retry command tag, offered as the way to ask for another attempt. */
  readonly retryTag: string;
}

/** The advice to try the same commit again, or to push another. */
export function retryAction(context: Pick<NoticeContext, "retryTag">): string {
  return `Comment ${tagHint(context.retryTag)} to try again at this commit, or push a new commit.`;
}

const sentences = (text: string): string[] => text.split(/(?<=[.!?])\s+/u);

/** Whether an action recommends the retry command. Pure. */
export function mentionsRetry(actions: readonly string[], retryTag: string): boolean {
  return actions.some((action) => action.includes(tagHint(retryTag)));
}

/** The actions without the sentences that recommend the retry command, and `instead` as the last one. Pure. */
export function withoutRetry(
  actions: readonly string[],
  retryTag: string,
  instead: string,
): string[] {
  const kept = actions.map((action) =>
    sentences(action)
      .filter((sentence) => !sentence.includes(tagHint(retryTag)))
      .join(" "),
  );
  return [...kept.filter((action) => action !== ""), instead];
}

/** The advice at a limit. A plain retry would only reach the limit again, so the reason names what helps. */
export const LIMIT_ACTION = "Take one of the steps named in the reason above.";

/** What a person can do about any stop of this kind; nothing for a kind that only informs. */
export function usualActions(kind: NoticeKind, retryTag: string): readonly string[] {
  if (INFORMATIONAL_NOTICES.includes(kind)) return [];
  if (kind === "limit-reached" || kind === "limit-parked") return [LIMIT_ACTION];
  if (kind === "budget-exhausted") {
    return [`Once the budget allows it, comment ${tagHint(retryTag)} to try again at this commit.`];
  }
  return [retryAction({ retryTag })];
}

/**
 * The notice for a blocked merge gate. The first blocker decides, so it gives
 * the notice its reason; every blocker is listed. Blocker messages are
 * host-written and hold no untrusted text. What several conditions say in the
 * same words is said once.
 *
 * @throws {TypeError} if `blockers` is empty: a gate that is not blocked posts nothing.
 */
export function gateBlockedNotice(context: NoticeContext, blockers: readonly Blocker[]): Notice {
  const first = blockers[0];
  if (first === undefined) throw new TypeError("a gate-blocked notice needs a blocker");
  const said = new Set<string>();
  const others = blockers.filter(({ reason, message }) => {
    const words = JSON.stringify([reason, message]);
    return !said.has(words) && said.add(words).size > 1;
  });
  return buildNotice({
    kind: "gate-blocked",
    threadKey: context.threadKey,
    head: context.head,
    reason: first.reason,
    what: "The pull request was not merged.",
    why:
      others.length === 0
        ? first.message
        : `${first.message} (${String(others.length)} more: ${others
            .map((blocker) => blocker.reason)
            .join(", ")})`,
    actions: [`Resolve the condition above. ${retryAction(context)}`],
  });
}

/** The notice for a review that produced no usable result after its bounded retries. */
export function reviewUnusableNotice(
  context: NoticeContext,
  reason: string,
  detail: string,
): Notice {
  return buildNotice({
    kind: "review-unusable",
    threadKey: context.threadKey,
    head: context.head,
    reason,
    what: "The review of this commit did not count.",
    why: detail,
    actions: [retryAction(context), "Review the change yourself."],
  });
}

/** The notice for fix work the host refused to push or could not verify. */
export function fixRejectedNotice(context: NoticeContext, reason: string, detail: string): Notice {
  return buildNotice({
    kind: "fix-rejected",
    threadKey: context.threadKey,
    head: context.head,
    reason,
    what: "The fixer's changes were not pushed.",
    why: detail,
    actions: [retryAction(context), "Make the change yourself and push it."],
  });
}

/**
 * The notice for the round brake: the loop stopped going round because fix
 * rounds ran out or the same finding kept returning.
 */
export function roundBrakeNotice(
  context: NoticeContext,
  reason: string,
  detail: string,
  kind: "limit-reached" | "limit-parked" = "limit-reached",
): Notice {
  const parked = kind === "limit-parked";
  return buildNotice({
    kind,
    threadKey: context.threadKey,
    head: context.head,
    reason,
    what: `The review and fix loop was ${parked ? "parked" : "stopped"}.`,
    why: detail,
    actions: [
      "Decide the open findings yourself, or split the change into smaller pull requests.",
      ...usualActions(kind, context.retryTag),
    ],
  });
}
