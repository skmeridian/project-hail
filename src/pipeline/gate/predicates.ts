import type { JobKind } from "../../core/types.js";
import { isListedBot } from "../../forge/types.js";
import type { Actor, EditState, ReviewThread } from "../../forge/types.js";
import type { Blocker, StrictBlocker } from "../types.js";
import { unreviewedMergeRefused } from "../../util/reviewStages.js";
import { decideBaseDrift } from "../merge/drift.js";
import { decideThreadResolution } from "../protocol/claims.js";
import type { ThreadResolutionInput } from "../protocol/claims.js";

import { describeChangeRequests } from "./changeRequests.js";
import { hostRules, unreadRules } from "./hostRules.js";
import type { ChecksInput, GateContext, ScanInput, UnboundCheck } from "./inputs.js";
import { block, cleanName, inlineName, need, unread } from "./predicateKit.js";
import type { Predicate } from "./predicateKit.js";

export type { Predicate } from "./predicateKit.js";

const MAX_PLACES = 5;

/** The reason of the wait for the pull request that this one is stacked on. */
export const BASE_STACKED = "base-stacked";

/** Text from the code host for a notice: every character outside a plain set becomes `?`. */
function plain(text: string, set = /[^A-Za-z0-9._/+-]/gu): string {
  return text.replace(set, "?").slice(0, 160);
}

/** The checks that name no producer, and the ids that reported them, for a notice. Pure. */
function unboundText(checks: readonly UnboundCheck[]): string {
  const quoted = (text: string): string => `\`${plain(text, /[^A-Za-z0-9 ._/+:*-]/gu)}\``;
  const some = (texts: readonly string[]): string => {
    const more = texts.length - MAX_PLACES;
    return [...texts.slice(0, MAX_PLACES), ...(more > 0 ? [`${String(more)} more`] : [])].join(
      ", ",
    );
  };
  const lines = checks
    .slice(0, MAX_PLACES)
    .map(({ name, reportedBy }) =>
      reportedBy.length === 0
        ? `${quoted(name)}: nothing with an id has reported it at this commit.`
        : `${quoted(name)}: reported at this commit by ${some(reportedBy.map(quoted))}.`,
    );
  const more = checks.length - lines.length;
  const known = checks.some(({ reportedBy }) => reportedBy.length > 0);
  return [
    ...lines,
    ...(more > 0 ? [`${String(more)} more.`] : []),
    ...(known
      ? ["Anyone who can post a check can choose its name, so look at who that is first."]
      : []),
  ].join(" ");
}

/**
 * Where the threads are, as `file:line`, for a notice. Pure.
 *
 * Invariant: a path comes from the pull request, so every character outside a
 * plain set becomes `?`; no comment text and no author is named.
 */
function placesOf(threads: readonly Pick<ReviewThread, "path" | "line">[]): string {
  const places = threads.slice(0, MAX_PLACES).map(({ path, line }) => {
    if (path === null) return "one not tied to a file";
    return `\`${plain(path)}${line === null ? "" : `:${String(line)}`}\``;
  });
  const more = threads.length - places.length;
  return [...places, ...(more > 0 ? [`${String(more)} more`] : [])].join(", ");
}

function route(
  predicate: string,
  reason: string,
  message: string,
  routeTo: JobKind,
): StrictBlocker {
  return { predicate, reason, message, stop: "route", routeTo };
}

/**
 * The author is on the trusted-author allowlist. First in the list: nothing
 * else is worth evaluating for a pull request Hail may not act on. Not being
 * allowlisted is a quiet skip, never a notice on a stranger's pull request.
 */
export const trustedAuthor: Predicate = {
  id: "trusted-author",
  inputs: ["consent"],
  check: (snapshot) =>
    need(snapshot.consent).authorTrusted
      ? "pass"
      : block("trusted-author", "untrusted-author", "The author is not on the allowlist.", "skip"),
  onUnreadable: "wait",
  onFail: "skip",
  recheckAtMerge: true,
};

/**
 * A human opted this pull request in. Absent consent is a deliberate pause
 * and ends quietly; unreadable consent is neither yes nor no, so it waits
 * and never counts as consent.
 */
export const consent: Predicate = {
  id: "consent",
  inputs: ["consent"],
  check: (snapshot) =>
    need(snapshot.consent).granted
      ? "pass"
      : block("consent", "no-consent", "The pull request is not opted in.", "skip"),
  onUnreadable: "wait",
  onFail: "skip",
  recheckAtMerge: true,
};

/** The pull request is open and not a draft. A draft parks until it is marked ready. */
export const openAndReady: Predicate = {
  id: "open",
  inputs: ["pr"],
  check: (snapshot) => {
    const pr = need(snapshot.pr);
    if (pr.state !== "open") {
      return block("open", "not-open", "The pull request is closed or already merged.", "skip");
    }
    // A park: it waits for "ready for review", and like every park it has an expiry.
    return pr.draft ? block("open", "draft", "The pull request is a draft.", "park") : "pass";
  },
  onUnreadable: "wait",
  onFail: "skip",
  recheckAtMerge: true,
};

/**
 * No hold is in force. A hold blocks merging whatever else is true. A body
 * that cannot be read is treated as held: the gate waits and tries again,
 * and never merges on a read it did not get.
 */
export const hold: Predicate = {
  id: "hold",
  inputs: ["bodyTrust"],
  check: (snapshot) => {
    const { holds, holdPlaces = [] } = need(snapshot.bodyTrust);
    if (holds.length === 0) return "pass";
    const message = ["A merge hold is in force on this pull request.", ...holdPlaces].join(" ");
    return block("hold", "hold", message, "refuse");
  },
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};

/**
 * No person's request for changes stands. It outranks every automated
 * approval, and it stands across new commits (`standingReviews`). Bot
 * accounts' reviews are judged by the review predicates, not here.
 */
export const noHumanChangesRequested: Predicate = {
  id: "human-review",
  inputs: ["changeRequests"],
  check: (snapshot) => {
    const requests = need(snapshot.changeRequests);
    return requests.standing.length === 0
      ? "pass"
      : block("human-review", "changes-requested", describeChangeRequests(requests), "refuse");
  },
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};

/**
 * A merge Hail would write itself needs a review that can block it. When no
 * stage is `required` (both `off`, both `advisory`, or one of each) nothing
 * reviewed the change in a way that counts, and the merge is refused unless
 * `allowUnreviewed` says so in as many words. A mode in which a person
 * merges needs no such switch. The rule itself is `unreviewedMergeRefused`,
 * shared with the configuration loader, so the two cannot disagree.
 */
export const reviewPolicy: Predicate = {
  id: "review-policy",
  inputs: [],
  check: (_snapshot, { config }) =>
    unreviewedMergeRefused(
      { internal: config.internalReview, external: config.externalReview },
      { allowUnreviewed: config.allowUnreviewed, mergeWrites: config.mergeWrites },
    )
      ? block(
          "review-policy",
          "unreviewed-merge",
          "No review stage is required for this repository, and merging without a required review has not been allowed.",
          "refuse",
        )
      : "pass",
  onUnreadable: "refuse",
  onFail: "refuse",
  recheckAtMerge: true,
};

/**
 * The internal review, when configuration requires it, passed at exactly
 * this head. Whether it is required is read from configuration and from
 * nowhere else: `advisory` and `off` pass without looking at the verdict
 * ("not required (config)"), and under `required` a missing verdict routes
 * to the review, never to a pass. A verdict for another commit says nothing
 * about this one; a `changes` verdict routes to the fixer.
 */
export const reviewAtHead: Predicate = {
  id: "approval-at-head",
  // The verdict is read inside `check`: it is not an input unless the stage is required.
  inputs: ["pr"],
  check: (snapshot, context) => {
    if (context.config.internalReview !== "required") return "pass";
    const head = need(snapshot.pr).headSha;
    const read = snapshot.internalVerdict;
    if (!read.ok) return unread("approval-at-head", read, "Could not read the review verdict.");
    const verdict = read.value;
    if (verdict === null || verdict.headSha !== head) {
      return route(
        "approval-at-head",
        "no-review-at-head",
        "No review verdict is recorded for the current commit.",
        "run.internal-review",
      );
    }
    return verdict.verdict === "pass"
      ? "pass"
      : route(
          "approval-at-head",
          "review-changes",
          "The review of the current commit asks for changes.",
          "run.fixer",
        );
  },
  onUnreadable: "wait",
  onFail: { route: "run.internal-review" },
  recheckAtMerge: true,
};

/**
 * The external reviewer chain, when configuration requires it, approved
 * exactly this head. `advisory` and `off` pass without looking at the
 * verdict. Whether it is required is read from the gate's configuration and
 * from nowhere else: a missing verdict never means "not required", so a
 * facts gatherer that returns nothing cannot open the gate on the internal
 * review alone. With a chain configured, no verdict asks for the review and
 * an approval of another commit asks again.
 */
export const externalReview: Predicate = {
  id: "external-review",
  // The verdict is read inside `check`: it is not an input when no chain is configured.
  inputs: ["pr"],
  check: (snapshot, context) => {
    if (context.config.externalReview !== "required") return "pass";
    const head = need(snapshot.pr).headSha;
    const read = snapshot.externalVerdict;
    if (!read.ok) {
      return unread("external-review", read, "Could not read the external reviewers' answer.");
    }
    const verdict = read.value;
    if (verdict === null) {
      return route(
        "external-review",
        "external-missing",
        "No external review is recorded for the current commit.",
        "run.external-review",
      );
    }
    switch (verdict.kind) {
      case "approved":
        return verdict.at === head
          ? "pass"
          : route(
              "external-review",
              "external-stale",
              "The external approval is for an earlier commit.",
              "run.external-review",
            );
      case "changes":
        return route(
          "external-review",
          "external-changes",
          "An external reviewer asks for changes.",
          "run.fixer",
        );
      case "waiting":
        return block(
          "external-review",
          "external-pending",
          "An external review is still pending.",
          "park",
        );
      case "stalled":
        return block(
          "external-review",
          "external-stalled",
          "The external review did not complete.",
          "refuse",
        );
    }
  },
  onUnreadable: "wait",
  onFail: { route: "run.external-review" },
  recheckAtMerge: true,
};

const FIXED_IN = /^\s*fixed in\s+`?([0-9a-f]{7,64})\b/iu;
const NAMES_TEST = /\btests?\s*:\s*\S/iu;

/** The commit a `Fixed in <sha>` reply names, in lower case, or null for any other reply. Pure. */
export function namedFix(body: string): string | null {
  return FIXED_IN.exec(body)?.[1]?.toLowerCase() ?? null;
}

/**
 * The claim a reply written by the bot rests on, for `decideThreadResolution`:
 * `Fixed in <sha>` naming a test (`Test: ...`) is `verified` when the commit
 * is one of `verifiedFixes` and `refuted` otherwise. Any other reply is
 * `accepted` when the host has it on record as a decline or a deferral
 * (`settled`), and rests on no claim (`null`) when it has not. Pure; accepts
 * `\n` and `\r\n`.
 *
 * Invariant: a claim stands by the host's own record, never by what the reply
 * says. An account with write access can change the bot's reply.
 */
export function replyClaim(
  body: string,
  verifiedFixes: readonly string[],
  settled: boolean,
): ThreadResolutionInput["claim"] {
  const named = namedFix(body);
  if (named !== null) {
    const verified =
      NAMES_TEST.test(body) && verifiedFixes.some((sha) => sha.toLowerCase().startsWith(named));
    return verified ? "verified" : "refuted";
  }
  return settled ? "accepted" : null;
}

/**
 * True when a reply written by the bot answers its thread: the same rule by
 * which the host resolves a thread (`decideThreadResolution`), so the gate
 * never counts a reply the host itself would not have resolved on.
 */
export function isCanonicalReply(
  body: string,
  verifiedFixes: readonly string[],
  settled: boolean,
  published = true,
): boolean {
  return decideThreadResolution({
    requested: true,
    claim: replyClaim(body, verifiedFixes, settled),
    replyPublished: published,
  }).resolve;
}

/**
 * Whether a reply under a trusted person's name is still that person's word.
 * An account with write access can change another account's comment, and it
 * then still stands under the first name.
 *
 * Invariant: by account id. A hidden reply does not count, nor does one that
 * was changed last by an account that is not trusted, or by one the code host
 * cannot name any more (`lastEditor` null). A code host that never names an
 * editor leaves `lastEditor` out: a changed reply cannot be recognised there
 * and counts, which the page of each such code host says.
 */
function isStillTheirs(reply: EditState, trusted: (editor: Actor) => boolean): boolean {
  if (reply.minimized === true) return false;
  if (reply.lastEditor === undefined || reply.edited === false) return true;
  return reply.lastEditor !== null && trusted(reply.lastEditor);
}

/**
 * Every review thread is resolved, and every current thread was answered. A
 * thread is answered by a qualifying reply: published (visible to everyone,
 * not pending), with text, and written by the bot's own account or a
 * trusted account, matched by the code host's account id and never by
 * login. The bot's own reply must also be canonical ({@link isCanonicalReply}):
 * an agent's "done" is a claim, and only a verified fix, a decline against a
 * `Spec:` line or a deferral to an issue answers a thread, each by the host's
 * own record of it. A trusted
 * person's reply is that person's decision and needs no form, but it must still
 * be theirs ({@link isStillTheirs}). A reply from
 * anyone else, the thread's opener included, answers nothing; nor does a
 * thread somebody clicked "resolve" on without a word. A thread the forge
 * marks as outdated (its code has since changed) needs no reply, only to be
 * resolved. An unreadable thread list counts as unresolved.
 */
export const threadsResolved: Predicate = {
  id: "threads-resolved",
  inputs: ["threads"],
  check: (snapshot, context) => {
    const threads = need(snapshot.threads);
    const { botId, trustedIds, bots, verifiedFixes, settledThreads } = context.inputs.replyAuthors;
    // Commits after the measured one may undo the fix. Only a review this gate requires at the head would see it.
    const { internalReview: internal, externalReview: external } = context.config;
    const reviewed = internal === "required" || external === "required";
    const known = (id: string | undefined): id is string => id !== undefined && id !== "";
    const answers = (
      thread: string,
      reply: (typeof threads)[number]["replies"][number],
    ): boolean => {
      const id = reply.author?.id;
      if (!reply.published || reply.body.trim() === "" || !known(id)) return false;
      const trusted = (account: Actor): boolean =>
        known(account.id) &&
        trustedIds.includes(account.id) &&
        !(bots !== undefined && isListedBot(account, bots));
      if (reply.author !== null && trusted(reply.author)) return isStillTheirs(reply, trusted);
      const settled = settledThreads?.includes(thread) === true;
      const verified = (verifiedFixes ?? []).filter(
        (fix) => fix.thread === thread && (fix.at === "measured" || reviewed),
      );
      return (
        id === botId &&
        isCanonicalReply(
          reply.body,
          verified.map(({ sha }) => sha),
          settled,
          reply.published,
        )
      );
    };
    const open = threads.filter((thread) => !thread.resolved);
    if (open.length > 0) {
      return block(
        "threads-resolved",
        "threads-unresolved",
        `${String(open.length)} review thread(s) are unresolved: ${placesOf(open)}. Read each one on the code host, then resolve it there; the author of this pull request or anyone with write access can. Hail leaves open what it may not resolve, such as a thread opened by an account it does not trust, or one with a comment by an account whose role it could not read.`,
        "refuse",
      );
    }
    const silent = threads.filter(
      (thread) =>
        thread.outdated !== true && !thread.replies.some((reply) => answers(thread.id, reply)),
    ).length;
    return silent === 0
      ? "pass"
      : block(
          "threads-resolved",
          "threads-unanswered",
          `${String(silent)} review thread(s) were resolved without a published answer: a verified fix, a decline or a deferral from Hail, or a reply from a trusted account that is not hidden and that nobody else changed.`,
          "refuse",
        );
  },
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};

const ROLE_UNREAD =
  "The role of an account that wrote an `on` or `off` command could not be read on the code host. While that is so, its `off` counts and its `on` does not. A maintainer named in the configuration can decide with a newer `on` or `off` command.";

/**
 * No trusted instruction is newer than the review: no fix work is queued,
 * and every comment that could change the decision was handled. Merging past
 * one would skip work a human asked for, or a command to stop.
 */
export const noPendingInstruction: Predicate = {
  id: "pending-instruction",
  inputs: [],
  check: (_snapshot, context) => {
    const pending = context.inputs.pendingInstruction;
    if (!pending.ok) {
      return unread(
        "pending-instruction",
        pending,
        "Could not determine whether an instruction is pending.",
      );
    }
    if (pending.value) {
      return route(
        "pending-instruction",
        "instruction-pending",
        "A trusted instruction is newer than the review.",
        "run.fixer",
      );
    }
    const { newComments } = context.inputs;
    if (!newComments.ok) {
      const message = "Could not determine whether a comment holds a new command.";
      return unread("pending-instruction", newComments, message);
    }
    if (newComments.value === "role-unread") {
      return block("pending-instruction", "command-role-unread", ROLE_UNREAD, "wait");
    }
    return newComments.value
      ? block("pending-instruction", "new-comments", "Hail is reading new comments.", "wait")
      : "pass";
  },
  onUnreadable: "wait",
  onFail: { route: "run.fixer" },
  recheckAtMerge: true,
};

/** The notice about rules of the code host that Hail read and cannot evaluate. Pure. */
function unevaluatedText(rules: NonNullable<ChecksInput["unevaluated"]>): string {
  const names = (kind: string): string => {
    const all = rules.filter((rule) => rule.kind === kind).map((rule) => inlineName(rule.name));
    const more = all.length > 5 ? ` and ${String(all.length - 5)} more` : "";
    return `${all.slice(0, 5).join(", ")}${more}`;
  };
  const has = (kind: string): boolean => rules.some((rule) => rule.kind === kind);
  return [
    ...(has("workflow")
      ? [
          `A ruleset of the code host requires a workflow: ${names("workflow")}. Hail does not evaluate required workflows yet.`,
        ]
      : []),
    ...(has("unknown")
      ? [`The code host has a type of rule that Hail does not know: ${names("unknown")}.`]
      : []),
    "Hail does not merge, because it cannot tell whether the rule is met. A person can merge this pull request.",
  ].join(" ");
}

const MAX_WORKFLOWS = 3;

/** The reason for each way a workflow file can differ, and what helps. */
const WORKFLOW_DIFFERS = {
  outdated: {
    reason: "checks-workflow-outdated",
    help: "The pull request does not change that file; the default branch has moved on. Bring this branch up to date with its base: merge the base into it (do not rebase) and push. The checks then run with the current file.",
  },
  changed: {
    reason: "checks-workflow-changed",
    help: "The pull request itself changes that file, so its own checks cannot vouch for it. A person has to look at that change and merge this pull request.",
  },
  differs: {
    reason: "checks-workflow-differs",
    help: "Compare the file with the one on the default branch. Bring that version into this branch, or let a person merge this pull request.",
  },
} as const;

/**
 * A required check reported and does not count, because another version of its
 * workflow file ran. Nothing that is waited for changes that, so a person is
 * told now. Pure.
 */
function otherWorkflowBlocker(
  id: string,
  { paths, branch, why }: NonNullable<ChecksInput["otherWorkflow"]>,
): StrictBlocker {
  const more =
    paths.length > MAX_WORKFLOWS ? ` and ${String(paths.length - MAX_WORKFLOWS)} more` : "";
  const files = `${paths.slice(0, MAX_WORKFLOWS).map(inlineName).join(", ")}${more}`;
  const where = branch === undefined ? "" : ` (${inlineName(branch)})`;
  const { reason, help } = WORKFLOW_DIFFERS[why];
  return block(
    id,
    reason,
    `A required check reported a result that does not count: it ran with another version of the workflow file than the default branch${where} has now: ${files}. ${help}`,
    "refuse",
  );
}

/**
 * Required checks are green for exactly this head. Pending parks until a
 * check event; a missing required check is not success, and one that names
 * no producer can never be satisfied, so it refuses at once, and so does one
 * that ran another version of its workflow file. A verdict for
 * another commit, or one that failed transiently, is retried quietly.
 */
export const checksGreen: Predicate = {
  id: "checks-green",
  inputs: ["pr"],
  check: (snapshot, context) => {
    const checks = context.inputs.checks;
    const id = "checks-green";
    if (checks.head !== need(snapshot.pr).headSha) {
      // A verdict for another commit says nothing about this one; the verdict for this one is on its way.
      return block(id, "checks-wrong-head", "The checks verdict is for another commit.", "retry");
    }
    switch (checks.verdict) {
      case "unreadable":
        // A timeout or a server error passes by itself: retry, say nothing. A lasting failure waits, with an expiry.
        return checks.transient === true
          ? block(
              id,
              "checks-transient",
              "The required checks could not be read just now.",
              "retry",
            )
          : block(
              id,
              "checks-unreadable",
              "The state of the required checks is not known.",
              "wait",
            );
      case "green":
        return "pass";
      case "pending":
        // One reason code for both, so a check that starts late does not start a new waiting time.
        return block(
          id,
          "checks-pending",
          checks.reason === "checks-not-reported"
            ? "A required check has not reported yet."
            : "Required checks are still running.",
          "park",
        );
      case "missing":
        if (checks.reason === "required-unbound") {
          // Waiting cannot fix this: it is a configuration problem, so a person is told now.
          return block(
            id,
            "required-unbound",
            [
              "A required check does not name the system that must produce it, so no result can be accepted for it.",
              ...(checks.unbound === undefined ? [] : [unboundText(checks.unbound)]),
            ].join(" "),
            "refuse",
          );
        }
        if (checks.reason === "required-unread") {
          return unreadRules(id, checks.unread ?? []);
        }
        if (checks.reason === "required-workflow" || checks.reason === "unknown-rule") {
          return block(id, checks.reason, unevaluatedText(checks.unevaluated ?? []), "refuse");
        }
        if (checks.otherWorkflow !== undefined) {
          return otherWorkflowBlocker(id, checks.otherWorkflow);
        }
        return block(
          id,
          "checks-missing",
          checks.reason === "no-checks-configured"
            ? "No check is required, here or on the code host, so nothing shows that this commit was tested. Name one in checks.required, or set checks.allow_no_checks."
            : "A required check has not reported.",
          "park",
        );
      case "red":
        return context.config.fixOnRedChecks
          ? route(id, "checks-red", "A required check failed.", "run.fixer")
          : block(id, "checks-red", "A required check failed.", "refuse");
    }
  },
  onUnreadable: "wait",
  onFail: "park",
  recheckAtMerge: true,
};

/** Ends the reason of a wait for a scan that has no result yet. */
const SCAN_PENDING = "-pending";

/** Whether a gate stop waits for the scan job, which wakes the gate. */
export function awaitsScan(blocker: Blocker): boolean {
  const { predicate, reason } = blocker;
  return (
    (predicate === secretsClean.id || predicate === vulnsWithinPolicy.id) &&
    reason === `${predicate}${SCAN_PENDING}`
  );
}

/** Ends the reason of a wait for a scan whose outcome could not be read. */
const SCAN_UNREADABLE = "-unreadable";
/** Ends the reason of a stop because a scan failed for good. */
const SCAN_FAILED = "-failed";

const scanReasons = (endings: readonly string[]): readonly string[] =>
  [secretsClean.id, vulnsWithinPolicy.id].flatMap((id) => endings.map((end) => `${id}${end}`));

/** Whether a gate stop waits for a result of either security scan, for whatever reason there is none. */
export function lacksScan({ reason }: Blocker): boolean {
  return scanReasons([SCAN_PENDING, SCAN_UNREADABLE]).includes(reason);
}

/**
 * The reasons of every stop that says a security scan did not finish: one
 * notice tells all of them. Empty when `blocker` is not such a stop.
 */
export function unfinishedScan({ reason }: Blocker): readonly string[] {
  const all = scanReasons([SCAN_FAILED, `${SCAN_PENDING}-expired`, `${SCAN_UNREADABLE}-expired`]);
  return all.includes(reason) ? all : [];
}

function scanPredicate(
  id: string,
  name: string,
  pick: (context: GateContext) => ScanInput,
  blockedReason: string,
  blockedMessage: string,
): Predicate {
  return {
    id,
    inputs: ["pr"],
    check: (snapshot, context) => {
      const scan = pick(context);
      if (scan.head !== need(snapshot.pr).headSha) {
        // The scan of another commit says nothing; the scan of this one is on its way.
        return block(id, `${id}-stale`, "The security scan is for another commit.", "retry");
      }
      if (scan.outcome === "pending") {
        const why = scan.tried
          ? `The ${name} of the current commit did not complete and is tried again.`
          : `There is no result of the ${name} for the current commit and base branch: no worker with a workspace has completed it. Check that one is running (\`hail worker --capabilities agent\`), and whether the base branch moves faster than a scan takes.`;
        return block(id, `${id}${SCAN_PENDING}`, why, "wait");
      }
      if (scan.outcome === "unreadable" && scan.tried === true) {
        const why = `The ${name} of the current commit failed every time it was tried.`;
        return block(id, `${id}${SCAN_FAILED}`, why, "refuse");
      }
      if (scan.outcome === "unreadable") {
        // Not a verdict on the change: wait for the scan. The wait has an expiry and then tells a person.
        return block(
          id,
          `${id}${SCAN_UNREADABLE}`,
          `The ${name} of the current commit did not complete.`,
          "wait",
        );
      }
      if (scan.outcome === "clean" || scan.outcome === "not-scanned") return "pass";
      const found = scan.found ?? [];
      const message =
        found.length === 0
          ? blockedMessage
          : [`The ${name} stops this pull request:`, ...found].join("\n");
      return block(id, blockedReason, message, "refuse");
    },
    onUnreadable: "wait",
    onFail: "refuse",
    recheckAtMerge: true,
  };
}

/** The secret scan of exactly this head is clean, or switched off. A failed or stale scan is a bounded wait, never a pass. */
export const secretsClean: Predicate = scanPredicate(
  "secrets-clean",
  "secret scan",
  (context) => context.inputs.secrets,
  "secrets-found",
  "The secret scan found a credential in the pull request.",
);

/** The vulnerability check of exactly this head is within policy. A failed or stale check is a bounded wait, never a pass. */
export const vulnsWithinPolicy: Predicate = scanPredicate(
  "vulns-within-policy",
  "vulnerability check",
  (context) => context.inputs.vulnerabilities,
  "vulns-blocked",
  "The pull request introduces a vulnerability above the allowed severity.",
);

/**
 * The pull request merges cleanly. A conflict routes to the resolver; a
 * forge that is still computing is a wait, never a refusal. When
 * configuration requires an up-to-date head, a head behind its base is
 * updated first or handed to a person, as the sync policy says, and "not
 * known" is never read as "up to date".
 */
export const mergeable: Predicate = {
  id: "mergeable",
  inputs: ["mergeability"],
  check: (snapshot, context) => {
    const state = need(snapshot.mergeability);
    if (state.conflicts === "conflicting") {
      return route(
        "mergeable",
        "conflict",
        "The branch conflicts with its base.",
        "run.resolve-conflict",
      );
    }
    if (state.conflicts === "unknown") {
      return block(
        "mergeable",
        "mergeability-unknown",
        "The code host is still computing mergeability.",
        "wait",
      );
    }
    // The strategy's own need for an up-to-date branch is already folded into `requireUpToDate`.
    const drift = decideBaseDrift({
      behindBase: state.behindBase,
      policy: context.config.sync,
      requireUpToDate: context.config.requireUpToDate,
      strategy: "merge",
      at: "gate",
    });
    switch (drift.kind) {
      case "proceed":
        return "pass";
      case "update-branch":
        return route(
          "mergeable",
          "behind-base",
          "The branch lacks commits from its base.",
          "run.update-branch",
        );
      case "unknown":
        return block(
          "mergeable",
          "base-drift-unknown",
          "Hail could not establish whether the branch contains the latest base commit, and the merge needs it to.",
          // Not a verdict: the code host has not said yet. A bounded wait, then a person is told.
          "wait",
        );
      case "leave":
      case "require-human":
        return block(
          "mergeable",
          "behind-base-human",
          "The branch is behind its base, and the configuration does not let Hail update it.",
          "refuse",
        );
    }
  },
  onUnreadable: "wait",
  onFail: { route: "run.resolve-conflict" },
  recheckAtMerge: true,
};

/**
 * The pull request points at a branch Hail merges into: the default branch,
 * or one the operator listed. Anything else is reviewed like every pull
 * request and never merged.
 *
 * Invariant: it waits only for a pull request that is open now. When that one
 * is merged or closed, the next look finds none and this refuses, so nothing
 * waits for something that is gone.
 */
export const baseBranch: Predicate = {
  id: "base-branch",
  inputs: [],
  check: (_snapshot, { inputs }) => {
    if (!inputs.base.ok) {
      return unread(
        "base-branch",
        inputs.base,
        "Could not read whether Hail merges into the base branch of the pull request.",
      );
    }
    const { branch, mergesInto, stackedOn } = inputs.base.value;
    if (mergesInto) return "pass";
    const base = { branch: cleanName(branch), stackedOn };
    if (stackedOn !== null) {
      const message = `The base branch is ${inlineName(branch)}, the branch of pull request ${String(stackedOn)}, which is still open. Hail does not merge into it. Once that one is merged, point this pull request at the branch it was merged into; Hail then goes on by itself, unless it has posted another notice about the base branch in between: then it needs a retry. It asks for approvals only after that.`;
      return { ...block("base-branch", BASE_STACKED, message, "park"), base };
    }
    const message = `The base branch is ${inlineName(branch)}, and that is not a branch Hail merges into. Point the pull request at the default branch, or ask the operator to list this one in \`merge.base_branches\`. Hail does not go on by itself after that: it needs a retry or a new commit.`;
    return { ...block("base-branch", "base-not-allowed", message, "refuse"), base };
  },
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};

/** No budget that covers this thread has stopped it. The budget module's exhaustion policy decides; the gate only obeys. */
export const budgetAvailable: Predicate = {
  id: "budget",
  inputs: [],
  check: (_snapshot, context) =>
    context.inputs.budget.stopped
      ? block(
          "budget",
          "budget-exhausted",
          "A budget that covers this pull request is exhausted.",
          "refuse",
        )
      : "pass",
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};

/**
 * What a gate condition means for Hail's own success on the commit of a merge
 * queue, where the queue merges without asking the gate again (ADR 0011).
 *
 * - `takes-back`: it must hold for a success, and a success goes back to
 *   pending when it does not hold any more or cannot be read.
 * - `needed`: it must hold for a new success, but takes no success back.
 * - `reviews`: the check is about it (`reviewCheckState`).
 * - `not-asked`: the check says nothing about it.
 */
export type QueueRole = "takes-back" | "needed" | "reviews" | "not-asked";

/** The universal gate in evaluation order, each condition with its role on a queue's commit. The only list. */
const UNIVERSAL: readonly (readonly [condition: Predicate, atQueue: QueueRole])[] = [
  [trustedAuthor, "needed"],
  [consent, "needed"],
  [openAndReady, "not-asked"],
  [hold, "takes-back"],
  [noHumanChangesRequested, "takes-back"],
  [budgetAvailable, "not-asked"],
  [reviewPolicy, "not-asked"],
  [reviewAtHead, "reviews"],
  // Comments nobody handled yet delay a new success, and a hold or an `off` among them takes one
  // back: `queueBlock.ts` asks that. Fix work that is queued is not asked for.
  [noPendingInstruction, "not-asked"],
  [externalReview, "reviews"],
  [threadsResolved, "takes-back"],
  [secretsClean, "not-asked"],
  [vulnsWithinPolicy, "not-asked"],
  [checksGreen, "not-asked"],
  // An entry that Hail made leaves the queue when its base changes (`queueHold.ts`).
  [baseBranch, "not-asked"],
  [hostRules, "not-asked"],
  [mergeable, "not-asked"],
];

/**
 * The universal gate, in evaluation order: who may act, whether a human
 * allows it, what the reviews say, then the mechanical conditions. Every
 * predicate is evaluated again on a fresh snapshot at the merge point.
 *
 * A `park` or a `wait` here is not a resting place by itself: the evaluator
 * gives each one an `expiresAt`, the handler registers its wait with that
 * expiry, and past it the same blocker comes back as a refusal. A check that
 * never reports or a reviewer that never answers ends in a notice, not in
 * silence.
 */
export const UNIVERSAL_PREDICATES: readonly Predicate[] = UNIVERSAL.map(([condition]) => condition);

/** The gate's conditions with `role` on the commit of a merge queue, in the gate's order. */
export function conditionsAtQueue(role: QueueRole): readonly Predicate[] {
  return UNIVERSAL.filter(([, atQueue]) => atQueue === role).map(([condition]) => condition);
}
