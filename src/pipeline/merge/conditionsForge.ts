/**
 * The conditions that belong to the merge alone: the operator's stop, when
 * and how this installation may merge, and whether the merge was already
 * made or requested. Whether the pull request MAY merge is the gate's
 * decision; see `eligibility.ts`.
 */
import { KILL_SWITCH_REASON } from "../../core/killSwitch.js";
import { tagHint } from "../notices.js";
import type { MergePrecondition } from "./refusal.js";
import { need, NOT_MERGED, refusal } from "./refusal.js";
import type { MergeRefusal } from "./types.js";
import { evaluateMergeWindow } from "./window.js";

/**
 * A pull request that is already merged or closed needs no decision. Checked
 * before the gate's answer so the result for a finished pull request is
 * "already merged", not "no consent" (the opt-in is often removed at merge).
 * It only ever ends quietly; a pull request that cannot be read is left to
 * the conditions that follow.
 */
export const settled: MergePrecondition = {
  id: "settled",
  check(ctx) {
    const read = ctx.facts.pr;
    if (!read.ok) return null;
    if (read.value.state === "merged") {
      return refusal(ctx, "pull-request", "already-merged", "skip");
    }
    if (read.value.state === "closed") return refusal(ctx, "pull-request", "closed", "skip");
    return null;
  },
};

/**
 * The pull request this plan is for is still open at the expected head. The
 * plan is built from these facts (branch names, fork flag), so they are
 * bound to the head the gate passed for.
 */
export const pullRequest: MergePrecondition = {
  id: "pull-request",
  check: (ctx) =>
    need(ctx, "pull-request", "the pull request", ctx.facts.pr, (pr) => {
      if (pr.state === "merged") return refusal(ctx, "pull-request", "already-merged", "skip");
      if (pr.state === "closed") return refusal(ctx, "pull-request", "closed", "skip");
      // A new head gets its own review and its own gate; this decision is void.
      if (pr.headSha !== ctx.facts.expectedHead)
        return refusal(ctx, "pull-request", "head-moved", "skip");
      return null;
    }),
};

/** How soon a merge looks at the kill switch again by itself. Lifting it wakes the merge at once. */
const KILL_SWITCH_RECHECK_MS = 15 * 60_000;

/**
 * The operator has not stopped all merging.
 *
 * A switch that cannot be read is "not now" whatever the cause: it lives in
 * Hail's own database, so no person at the pull request can do anything about
 * it, and it is often back a moment later. The worker bounds the retries and
 * a job that uses them up ends with its own notice.
 */
export const killSwitch: MergePrecondition = {
  id: "kill-switch",
  check(ctx) {
    const read = ctx.facts.killSwitch;
    if (!read.ok) return refusal(ctx, "kill-switch", `kill-switch-${read.why}`, "retry");
    if (!read.value) return null;
    return refusal(ctx, "kill-switch", KILL_SWITCH_REASON, "wait", {
      retryAt: new Date(ctx.now.getTime() + KILL_SWITCH_RECHECK_MS),
      say: {
        what: "The pull request is ready and has not been merged yet.",
        why: "An operator has stopped all merging by this Hail installation.",
        actions: [
          "Nothing is needed: Hail merges when the operator allows merging again.",
          "Or merge by hand if it cannot wait.",
        ],
      },
    });
  },
};

/** The current time is inside a merge window and outside every freeze. */
export const window: MergePrecondition = {
  id: "window",
  check(ctx) {
    const state = evaluateMergeWindow(ctx.now, ctx.config);
    if (state.open) return null;
    const why =
      state.reason === "freeze"
        ? "A merge freeze is in force."
        : state.reason === "outside-window"
          ? "The current time is outside the configured merge windows."
          : "A configured merge window could not be understood, so merging is closed.";
    return refusal(
      ctx,
      "window",
      state.reason === "freeze" ? "merge-freeze" : state.reason,
      "wait",
      {
        retryAt: state.until,
        say: {
          what: "The pull request is ready and has not been merged yet.",
          why,
          actions:
            state.reason === "window-invalid"
              ? ["Ask the operator to correct merge.windows."]
              : [
                  "Nothing is needed: Hail merges when merging opens again.",
                  "Or merge by hand if it cannot wait.",
                ],
        },
      },
    );
  },
};

/** The configured strategy and mode are ones the repository offers. */
export const strategy: MergePrecondition = {
  id: "strategy",
  check(ctx) {
    const { config, capabilities } = ctx;
    const invalid = (reason: string, why: string): MergeRefusal =>
      refusal(ctx, "strategy", reason, "refuse", {
        say: {
          what: NOT_MERGED,
          why,
          actions: ["Ask the operator to correct the merge configuration."],
        },
      });
    if (config.mode !== "manual" && !capabilities.strategies.includes(config.strategy)) {
      return invalid(
        "strategy-not-allowed",
        "The configured merge strategy is not allowed by this repository.",
      );
    }
    if (config.mode === "auto-merge" && !capabilities.autoMerge) {
      return invalid(
        "mode-unsupported",
        "Auto-merge is configured but this repository does not offer it.",
      );
    }
    if (config.mode === "queue" && !capabilities.mergeQueue) {
      return invalid(
        "mode-unsupported",
        "A merge queue is configured but this repository does not have one.",
      );
    }
    return null;
  },
};

/** In queue mode: the queue has not already rejected this head. */
export const queue: MergePrecondition = {
  id: "queue",
  check(ctx) {
    if (ctx.config.mode !== "queue") return null;
    return need(ctx, "queue", "the merge queue history", ctx.facts.queueFailure, (failure) => {
      // A queue failure is bound to its head: only a new head or a person clears it.
      if (failure !== null && failure.head === ctx.facts.expectedHead) {
        return refusal(ctx, "queue", "queue-failed-at-head", "refuse", {
          say: {
            what: NOT_MERGED,
            why: "The merge queue already removed this commit once, and Hail does not enqueue the same commit again by itself.",
            actions: [
              `Push a fix. If the queue failure had nothing to do with this change, comment ${tagHint(ctx.config.retryTag)} instead.`,
            ],
          },
        });
      }
      return null;
    });
  },
};

/** The queue entry or auto-merge this plan would request does not already exist. */
export const alreadyDone: MergePrecondition = {
  id: "already-requested",
  check: (ctx) =>
    need(ctx, "already-requested", "the pull request", ctx.facts.pr, (pr) => {
      if (ctx.config.mode === "queue" && pr.inQueue === true) {
        return refusal(ctx, "already-requested", "already-queued", "skip");
      }
      if (ctx.config.mode === "auto-merge" && pr.autoMergeArmed === true) {
        return refusal(ctx, "already-requested", "already-armed", "skip");
      }
      return null;
    }),
};
