import type { JobKind } from "../../core/types.js";
import type { InvariantPredicate, Readable, StopKind, StrictBlocker } from "../types.js";
import { decideBaseDrift } from "../merge/drift.js";

import type { GateContext, ScanInput } from "./inputs.js";

/**
 * A gate predicate over the snapshot and the other modules' results. Every
 * universal predicate guards an invariant, so none can be written to pass on
 * an unreadable input.
 */
export type Predicate = InvariantPredicate<GateContext>;

/**
 * Reads a snapshot field inside a predicate's `check`. The evaluator calls
 * `check` only when every declared input is readable, so reaching the throw
 * means a predicate read a field it did not declare.
 */
function need<T>(field: Readable<T>): T {
  if (!field.ok) throw new TypeError("gate predicate read an input it did not declare");
  return field.value;
}

function block(
  predicate: string,
  reason: string,
  message: string,
  stop: Exclude<StopKind, "route">,
): StrictBlocker {
  return { predicate, reason, message, stop };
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
  check: (snapshot) =>
    need(snapshot.bodyTrust).holds.length === 0
      ? "pass"
      : block("hold", "hold", "A merge hold is in force on this pull request.", "refuse"),
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};

/**
 * No human has requested changes. A person's request outranks every
 * automated approval. Bot accounts' reviews are judged by the review
 * predicates, not here.
 */
export const noHumanChangesRequested: Predicate = {
  id: "human-review",
  inputs: ["approval"],
  check: (snapshot) =>
    need(snapshot.approval).approvers.some(
      (record) => record.state === "changes_requested" && record.approver.isBot !== true,
    )
      ? block("human-review", "changes-requested", "A human reviewer requested changes.", "refuse")
      : "pass",
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};

/**
 * The internal review passed at exactly this head. A verdict for another
 * commit says nothing about this one; no verdict routes to a review, a
 * `changes` verdict routes to the fixer.
 */
export const reviewAtHead: Predicate = {
  id: "approval-at-head",
  inputs: ["pr", "internalVerdict"],
  check: (snapshot) => {
    const head = need(snapshot.pr).headSha;
    const verdict = need(snapshot.internalVerdict);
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
 * The external reviewer chain, when one is configured, approved exactly this
 * head. No chain passes; an approval of another commit asks again.
 */
export const externalReview: Predicate = {
  id: "external-review",
  inputs: ["pr", "externalVerdict"],
  check: (snapshot) => {
    const head = need(snapshot.pr).headSha;
    const verdict = need(snapshot.externalVerdict);
    if (verdict === null) return "pass";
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

/** Every review thread is resolved. An unreadable thread list counts as unresolved. */
export const threadsResolved: Predicate = {
  id: "threads-resolved",
  inputs: ["threads"],
  check: (snapshot) => {
    const open = need(snapshot.threads).filter((thread) => !thread.resolved).length;
    return open === 0
      ? "pass"
      : block(
          "threads-resolved",
          "threads-unresolved",
          `${String(open)} review thread(s) are unresolved.`,
          "refuse",
        );
  },
  onUnreadable: "wait",
  onFail: "refuse",
  recheckAtMerge: true,
};

/**
 * No trusted instruction is newer than the review, and no fix work is
 * queued. Merging past one would skip work a human asked for.
 */
export const noPendingInstruction: Predicate = {
  id: "pending-instruction",
  inputs: [],
  check: (_snapshot, context) => {
    const pending = context.inputs.pendingInstruction;
    if (!pending.ok) {
      return block(
        "pending-instruction",
        pending.why === "rate-limited" ? "rate-limited" : "unreadable",
        "Could not determine whether an instruction is pending.",
        "wait",
      );
    }
    return pending.value
      ? route(
          "pending-instruction",
          "instruction-pending",
          "A trusted instruction is newer than the review.",
          "run.fixer",
        )
      : "pass";
  },
  onUnreadable: "wait",
  onFail: { route: "run.fixer" },
  recheckAtMerge: true,
};

/**
 * Required checks are green for exactly this head. Pending parks until a
 * check event; a missing required check is not success; a verdict for
 * another commit is treated as not yet known.
 */
export const checksGreen: Predicate = {
  id: "checks-green",
  inputs: ["pr"],
  check: (snapshot, context) => {
    const checks = context.inputs.checks;
    const id = "checks-green";
    if (checks.head !== need(snapshot.pr).headSha || checks.verdict === "unreadable") {
      return block(
        id,
        "checks-unreadable",
        "The state of the required checks is not known.",
        "wait",
      );
    }
    switch (checks.verdict) {
      case "green":
        return "pass";
      case "pending":
        return block(id, "checks-pending", "Required checks are still running.", "park");
      case "missing":
        return block(id, "checks-missing", "A required check has not reported.", "park");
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

function scanPredicate(
  id: string,
  pick: (context: GateContext) => ScanInput,
  blockedReason: string,
  blockedMessage: string,
): Predicate {
  return {
    id,
    inputs: ["pr"],
    check: (snapshot, context) => {
      const scan = pick(context);
      if (scan.head !== need(snapshot.pr).headSha || scan.outcome === "unreadable") {
        return block(
          id,
          `${id}-unreadable`,
          "A security scan of the current commit did not complete.",
          "refuse",
        );
      }
      return scan.outcome === "clean" ? "pass" : block(id, blockedReason, blockedMessage, "refuse");
    },
    onUnreadable: "refuse",
    onFail: "refuse",
    recheckAtMerge: true,
  };
}

/** The secret scan of exactly this head is clean. A failed or stale scan blocks. */
export const secretsClean: Predicate = scanPredicate(
  "secrets-clean",
  (context) => context.inputs.secrets,
  "secrets-found",
  "The secret scan found a credential in the pull request.",
);

/** The vulnerability check of exactly this head is within policy. A failed or stale check blocks. */
export const vulnsWithinPolicy: Predicate = scanPredicate(
  "vulns-within-policy",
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
      policy: context.config.sync ?? "merge-base",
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
          "refuse",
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
 * The universal gate, in evaluation order: who may act, whether a human
 * allows it, what the reviews say, then the mechanical conditions. Every
 * predicate is evaluated again on a fresh snapshot at the merge point.
 *
 * A `park` here is not a resting place by itself: the handler that acts on
 * it registers a wait WITH an expiry, so a check that never reports or a
 * reviewer that never answers ends in a notice, not in silence.
 */
export const UNIVERSAL_PREDICATES: readonly Predicate[] = [
  trustedAuthor,
  consent,
  openAndReady,
  hold,
  noHumanChangesRequested,
  budgetAvailable,
  reviewAtHead,
  noPendingInstruction,
  externalReview,
  threadsResolved,
  secretsClean,
  vulnsWithinPolicy,
  checksGreen,
  mergeable,
];
