/**
 * What the fixer is asked to work on at one head: the open blocking findings
 * of the internal review and of the external reviewers, under the stage
 * policy.
 */
import { createHash } from "node:crypto";

import type { VerdictRecord } from "../../core/types.js";
import { currentChecks, wasEdited } from "../../forge/types.js";
import type { Actor, PullRequest, ReviewThread } from "../../forge/types.js";
import { fingerprintFinding } from "../protocol/findingIdentity.js";
import type { Severity } from "../types.js";
import type { Scope } from "./common.js";
import type { FailingCheck } from "./fixPorts.js";
import { isAuthorsOwn } from "./fixThreads.js";
import type { TextTrust, WrittenText } from "./fixThreads.js";
import type { ReviewStagePolicy } from "./ports.js";
import { newestReviewAt, OWN_SOURCES } from "./reviewAtHead.js";
import { storedFindings } from "./reviewPrompt.js";
import type { PresentBase } from "./reviewedBase.js";
import type { StoredFinding } from "./reviewPrompt.js";
import { isSizeFinding, isSuperseded } from "./shared.js";

/**
 * The record that an external finding was declined on a trusted instruction,
 * keyed `<head>:<finding id>`. It is not a verdict: the reviewer has not
 * agreed to anything.
 */
export const EXTERNAL_DECLINED_EFFECT = "fix-external-declined";
/**
 * One row per head: every finding a round left open, and the facts of its notice.
 * The key is the head. Older rows are one per finding, keyed by the finding.
 */
export const LEFT_OPEN_EFFECT = "fix-left-open";

/** An external reviewer states no severity; its request for changes ranks as this one. */
const EXTERNAL_SEVERITY: Severity = "MAJOR";

const SOURCES = ["thread", "comment", "review", "check"] as const;

/** One finding of an external reviewer as its verdict row names it. */
export interface ExternalRef {
  readonly source: (typeof SOURCES)[number];
  readonly id: string;
  readonly path?: string;
  readonly line?: number;
  /** Present only where the text is not on the code host (a review by a local agent). */
  readonly body?: string;
}

/** The newest record of each external reviewer that asks for changes at `head`. Pure. */
function objectionsAt(records: readonly VerdictRecord[], head: string): VerdictRecord[] {
  const newest = new Map<string, VerdictRecord>();
  for (const record of records) {
    if (record.headSha !== head) continue;
    if (OWN_SOURCES.includes(record.source)) continue;
    const known = newest.get(record.source);
    if (known === undefined || (record.seq ?? Infinity) >= (known.seq ?? 0)) {
      newest.set(record.source, record);
    }
  }
  return [...newest.values()].filter((record) => record.verdict === "changes");
}

/**
 * The configured names of the external reviewers that ask for changes at
 * `head`. Pure.
 *
 * Invariant: a reviewer whose newest answer at this head approves is not named.
 */
export function objectorsAt(records: readonly VerdictRecord[], head: string): string[] {
  return objectionsAt(records, head).map((record) => record.source);
}

/**
 * The findings the external reviewers have on record at `head`. Pure.
 *
 * Invariant: only the newest row of each reviewer at this head counts, so an
 * approval after a request for changes withdraws it; a malformed entry is
 * dropped, never guessed at.
 */
export function externalRefsAt(records: readonly VerdictRecord[], head: string): ExternalRef[] {
  const refs = new Map<string, ExternalRef>();
  for (const record of objectionsAt(records, head)) {
    const raw: unknown = record.detail["findings"];
    for (const item of Array.isArray(raw) ? (raw as readonly unknown[]) : []) {
      if (typeof item !== "object" || item === null) continue;
      const { source, id, path, line, body } = item as Record<string, unknown>;
      const known = SOURCES.find((name) => name === source);
      if (known === undefined || typeof id !== "string" || id === "") continue;
      refs.set(`${known}:${id}`, {
        source: known,
        id,
        ...(typeof path === "string" ? { path } : {}),
        ...(typeof line === "number" ? { line } : {}),
        ...(typeof body === "string" ? { body } : {}),
      });
    }
  }
  return [...refs.values()];
}

/**
 * The id a disposition names an external finding by. A review thread keeps
 * its own id, so its claim and its reply are about one thing; anything else
 * is prefixed with its source, and hashed where the result protocol could
 * not carry it (a check name may hold spaces). Pure.
 */
export function externalFindingId(ref: Pick<ExternalRef, "source" | "id">): string {
  if (ref.source === "thread") return ref.id;
  const id = `${ref.source}:${ref.id}`;
  if (/^[A-Za-z0-9_:/.=+-]{1,128}$/u.test(id)) return id;
  return `${ref.source}:${createHash("sha256").update(ref.id).digest("hex").slice(0, 16)}`;
}

/**
 * A reviewer's own text as a finding, titled by its first line. Pure. It
 * states no severity, so it ranks as {@link EXTERNAL_SEVERITY}.
 */
export function quotedFinding(ref: Omit<ExternalRef, "body">, text: string): StoredFinding {
  const title = text.split(/\r?\n/u, 1)[0]?.slice(0, 200).trim() ?? "";
  const named = title === "" ? `${ref.source}:${ref.id}` : title;
  const where = {
    ...(ref.path === undefined ? {} : { file: ref.path }),
    ...(ref.line === undefined ? {} : { line: ref.line }),
  };
  return {
    ...{ id: externalFindingId(ref), severity: EXTERNAL_SEVERITY, title: named, body: text },
    ...where,
    // The same recipe as the external stage's own, so a finding that comes back is recognised.
    fingerprint: fingerprintFinding({ title: named, ...where }, "external"),
  };
}

/** An external finding as the code host shows it now. */
type Live = { readonly state: "gone" } | { readonly state: "open"; readonly text: string | null };

/**
 * Reads the external findings from the code host, now. A failed read
 * propagates: it is never "nothing is open".
 *
 * Invariant: `gone` is answered only for what the reviewer chain no longer
 * counts either (a resolved or outdated thread, a comment or review that is
 * not there, a check that does not fail), so handing the head back to the
 * external stage cannot come straight back here.
 *
 * A text that somebody untrusted may have changed is open without text.
 */
async function readLive(
  scope: Scope,
  pull: PullRequest,
  refs: readonly ExternalRef[],
  threads: readonly ReviewThread[],
  trust: (author: Actor | null) => Promise<TextTrust>,
): Promise<(ref: ExternalRef) => Promise<Live>> {
  const { host, pr } = scope;
  const wanted = (source: ExternalRef["source"]): boolean =>
    refs.some((ref) => ref.source === source && ref.body === undefined);
  const texts = wanted("review") ? ((await host.reviews.texts?.(pr)) ?? []) : [];
  const [comments, reviews, checks] = await Promise.all([
    wanted("comment") ? host.comments.list({ kind: "pr", ...pr }) : [],
    wanted("review") ? host.reviews.list(pr) : [],
    wanted("check") ? host.checks.atCommit(pr.repo, pull.headSha) : [],
  ]);
  const gone: Live = { state: "gone" };
  const open = (text: string): Live => ({ state: "open", text: text.trim() === "" ? null : text });
  /** The text, or none where an account that is not trusted may have changed it. */
  const written = async (item: WrittenText & { readonly body: string }): Promise<Live> =>
    open((await isAuthorsOwn(item, trust)) ? item.body : "");
  return async (ref) => {
    if (ref.body !== undefined) return open(ref.body);
    switch (ref.source) {
      case "thread": {
        const thread = threads.find((item) => item.id === ref.id);
        if (thread === undefined || thread.resolved || thread.outdated === true) return gone;
        return written(thread);
      }
      case "comment": {
        const comment = comments.find((item) => item.id === ref.id);
        if (comment === undefined) return gone;
        const edited = wasEdited(comment);
        return written({ ...comment, ...(edited === undefined ? {} : { edited }) });
      }
      case "review": {
        const review = reviews.find((item) => item.id === ref.id);
        if (review === undefined || review.state === "dismissed") return gone;
        const text = texts.find(({ reviewId }) => reviewId === ref.id);
        return text === undefined ? open("") : written(text);
      }
      case "check": {
        const failing = currentChecks(checks, pull.headSha).find(
          (run) =>
            run.name === ref.id &&
            (run.conclusion === "failure" || run.conclusion === "action_required"),
        );
        if (failing === undefined) return gone;
        const where = failing.url === undefined ? "" : ` (${failing.url})`;
        return open(`Check "${ref.id}" concluded ${String(failing.conclusion)}${where}.`);
      }
    }
  };
}

/** The work of one fix round, and what is open besides it. */
export interface FixWork {
  /** Handed to the fixer; each needs a disposition. Never a size finding. */
  readonly findings: readonly StoredFinding[];
  /** The ids among `findings` that the internal review gave; a review thread's id is never one of them. */
  readonly internalIds: readonly string[];
  /** Ids that block: the round leaves the head open while one of them has no accepted answer. */
  readonly blockingIds: readonly string[];
  /** Blocking findings of the internal review, size findings included. */
  readonly internalBlockingIds: readonly string[];
  /** Blocking external findings already declined at this head, which the reviewer still raises. */
  readonly declined: number;
  /** Those of {@link declined} whose text can still be read. */
  readonly declinedFindings: readonly StoredFinding[];
  /** Failing required checks a fixer already declined at this head on a trusted instruction. */
  readonly declinedChecks: number;
  /** The failing required checks among `findings`, whose logs the fixer is given. */
  readonly checks: readonly FailingCheck[];
  /** Blocking external findings whose text cannot be read, so no fixer can answer them. */
  readonly unreadable: number;
}

/** What {@link readFixWork} decides from. */
export interface FixWorkInput {
  readonly scope: Scope;
  readonly pull: PullRequest;
  readonly history: readonly VerdictRecord[];
  readonly stages: ReviewStagePolicy;
  /** `review.blocking_severities`: which advisory findings are worth a fix round. */
  readonly fixSeverities: readonly Severity[];
  /** The base of the pull request now: a review on another one is not worked on. */
  readonly present: PresentBase;
  /** True when a round at this head already answered the advisory findings. */
  readonly answeredBefore: boolean;
  /**
   * True for the one round of a commit that an advisory external review was
   * given (`takeAdvisoryFix`): its findings count, whatever an earlier round at
   * this commit answered.
   */
  readonly forExternal?: boolean;
  /** What the fixer may read of an account's text (`fixTrust`). */
  readonly trust: (author: Actor | null) => Promise<TextTrust>;
  /** Whether the external finding with this id was declined at this head. */
  declinedAt(findingId: string): Promise<boolean>;
  /**
   * The required checks failing at this head (`FixSettings.failingChecks`);
   * null when the repository has no fixer to hand them to. An empty list means
   * "read, and nothing fails"; it never stands for "not read".
   */
  readonly failingChecks: (() => Promise<readonly FailingCheck[]>) | null;
}

type AdvisoryRule = Pick<FixWorkInput, "stages" | "fixSeverities" | "answeredBefore">;

/** Whether an advisory finding of a severity is worth a round at this head. */
function advisoryFilter(rule: AdvisoryRule): (severity: Severity) => boolean {
  return (severity) =>
    rule.stages.advisoryFindings === "fix" &&
    !rule.answeredBefore &&
    rule.fixSeverities.includes(severity);
}

/**
 * What one internal review leaves to do: everything it left open, what the
 * fixer is handed (never a size finding, and nothing at all while a finding
 * says that the change is superseded), and the ids that block. Pure.
 */
export function internalWork(
  review: VerdictRecord | null,
  rule: AdvisoryRule,
): {
  readonly open: readonly StoredFinding[];
  readonly findings: StoredFinding[];
  readonly blockingIds: readonly string[];
} {
  const open = review?.verdict === "changes" ? storedFindings(review) : [];
  const required = rule.stages.internal === "required";
  const wantsAdvisory = advisoryFilter(rule);
  const own = open.filter(({ severity }) =>
    required ? severity !== "MINOR" : wantsAdvisory(severity),
  );
  return {
    open,
    findings: open.some(isSuperseded) ? [] : own.filter((finding) => !isSizeFinding(finding)),
    blockingIds: required ? own.map((finding) => finding.id) : [],
  };
}

/**
 * Collects the open findings a fix round is for.
 *
 * Invariants:
 * - Every open blocking finding at the head counts, whichever `required`
 *   stage raised it: a pass of one stage never hides what another asked for.
 * - An `advisory` stage's findings are handed on only when the repository has
 *   advisory findings fixed and `fixSeverities` covers them, at most once per
 *   head (`forExternal` is a round of their own), and they never block. A stage that is `off` gives none.
 * - An external finding is read from the code host now, and a review thread
 *   keeps its own id. One whose id an internal finding also uses is counted
 *   as unreadable, because an answer to it would be ambiguous. A declined
 *   finding whose text cannot be read is unreadable too, so a stop cannot
 *   go silent while it is open.
 * - A failing required check is work of its own, in every combination of
 *   stages, and blocks. It is asked about only when no review finding is
 *   open: a fix moves the head, and the checks then run again anyway.
 */
export async function readFixWork(input: FixWorkInput): Promise<FixWork> {
  const { scope, pull, history, stages, present } = input;
  const head = pull.headSha;
  const wantsAdvisory = advisoryFilter(input);

  const internal = stages.internal === "off" ? null : newestReviewAt(history, head, present);
  const own = internalWork(internal, input);
  const { findings, blockingIds: internalBlockingIds } = own;
  if (internalBlockingIds.length > 0 && own.open.some(isSuperseded)) {
    // A person decides first whether the change is needed at all, so nothing else is read either.
    // An advisory stage holds nothing up: what the others ask for goes on below.
    const none = {
      declined: 0,
      declinedFindings: [],
      declinedChecks: 0,
      checks: [],
      unreadable: 0,
    };
    const ids = { internalIds: [], blockingIds: internalBlockingIds, internalBlockingIds };
    return { findings, ...ids, ...none };
  }
  const internalIds = findings.map((finding) => finding.id);
  const blockingIds = [...internalBlockingIds];
  const declinedFindings: StoredFinding[] = [];
  let declined = 0;
  let unreadable = 0;

  const blocks = stages.external === "required";
  const refs =
    blocks ||
    (stages.external === "advisory" &&
      (input.forExternal === true || wantsAdvisory(EXTERNAL_SEVERITY)))
      ? externalRefsAt(history, head)
      : [];
  if (refs.length > 0) {
    const threads = refs.some((ref) => ref.source === "thread")
      ? await scope.host.threads.list(scope.pr)
      : [];
    const live = await readLive(scope, pull, refs, threads, input.trust);
    const taken = new Set(own.open.map((finding) => finding.id));
    for (const ref of refs) {
      const now = await live(ref);
      if (now.state === "gone") continue;
      const id = externalFindingId(ref);
      if (await input.declinedAt(id)) {
        if (blocks) {
          declined += 1;
          if (now.text !== null && !taken.has(id)) {
            declinedFindings.push(quotedFinding(ref, now.text));
          } else if (now.text === null) {
            unreadable += 1;
          }
        }
        continue;
      }
      if (now.text === null || taken.has(id)) {
        if (blocks) unreadable += 1;
        continue;
      }
      findings.push(quotedFinding(ref, now.text));
      if (blocks) blockingIds.push(id);
    }
  }
  let declinedChecks = 0;
  const checks: FailingCheck[] = [];
  const noFinding = findings.length + internalBlockingIds.length + declined + unreadable === 0;
  if (noFinding && input.failingChecks !== null) {
    for (const check of await input.failingChecks()) {
      const removal = check.queueRemoval;
      const id = externalFindingId({
        source: "check",
        id: removal === undefined ? check.name : `${check.name}@${removal}`,
      });
      if (await input.declinedAt(id)) {
        declinedChecks += 1;
        continue;
      }
      if (blockingIds.includes(id)) continue;
      const title = `Required check "${check.name}" failed`.slice(0, 200);
      const where = check.url === undefined ? "" : ` Its result: ${check.url}`;
      // The queue's commit has a newer base. A test that passes here is not a fix.
      const body =
        removal === undefined
          ? `${title}. Find the cause in this change and repair it. Do not weaken the check.${where}`
          : `${title} on the commit of the merge queue, which had the base branch merged in. Find the test that failed: run the tests, or read them where you may run none, also those that run only in the merge queue. When it passes in the working copy, change nothing and defer this finding, and give that as the reason.${where}`;
      findings.push({
        id,
        severity: EXTERNAL_SEVERITY,
        title,
        body,
        fingerprint: fingerprintFinding({ title }, "external"),
      });
      checks.push(check);
      blockingIds.push(id);
    }
  }
  return {
    ...{ findings, internalIds, blockingIds, internalBlockingIds },
    ...{ declined, declinedFindings, declinedChecks, unreadable, checks },
  };
}
