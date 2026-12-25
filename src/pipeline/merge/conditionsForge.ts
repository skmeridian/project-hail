/**
 * Merge preconditions about the forge's view of the pull request, and about
 * when and how this installation may merge.
 */
import { decideBaseDrift } from "./drift.js";
import type { MergePrecondition } from "./refusal.js";
import { need, NOT_MERGED, refusal } from "./refusal.js";
import type { MergeRefusal } from "./types.js";
import { evaluateMergeWindow } from "./window.js";

/** No conflict with the base. "Unknown" is a bounded wait that ends in a notice, never an immediate refusal. */
export const mergeable: MergePrecondition = {
  id: "mergeable",
  check: (ctx) =>
    need(ctx, "mergeable", "whether the pull request can merge", ctx.facts.mergeability, (m) => {
      if (m.conflicts === "none") return null;
      if (m.conflicts === "conflicting") {
        return refusal(ctx, "mergeable", "conflict", "route", { routeTo: "run.resolve-conflict" });
      }
      // The forge is still computing. That is a wait, never a refusal; only its age makes it a person's problem.
      const since = ctx.facts.headSince?.getTime();
      const limit = Math.max(0, ctx.config.mergeabilityWaitMs);
      if (since !== undefined && !Number.isNaN(since) && ctx.now.getTime() - since < limit) {
        return refusal(ctx, "mergeable", "mergeability-unknown", "wait", {
          retryAt: new Date(since + limit),
        });
      }
      // A park that tells a person now; it is not a silent wait.
      return refusal(ctx, "mergeable", "mergeability-stuck", "park", {
        say: {
          what: "The pull request is waiting and has not been merged.",
          why: "The code host has not said whether this pull request can merge, for longer than the configured wait.",
          actions: [
            "Open the pull request on the code host; viewing it or pushing an empty commit usually makes the host recompute.",
            "Hail continues by itself once the code host answers.",
          ],
        },
      });
    }),
};

/** The pull request is not a draft. */
export const draft: MergePrecondition = {
  id: "draft",
  check: (ctx) =>
    need(ctx, "draft", "the pull request", ctx.facts.pr, (pr) =>
      pr.draft
        ? refusal(ctx, "draft", "draft", "park", {
            say: {
              what: "The pull request is ready to merge but is still a draft.",
              why: "Hail does not merge drafts.",
              actions: ["Mark the pull request as ready for review."],
            },
          })
        : null,
    ),
};

/** The head contains the base where that is required; otherwise drift is ignored. */
export const upToDate: MergePrecondition = {
  id: "up-to-date",
  check: (ctx) =>
    need(
      ctx,
      "up-to-date",
      "whether the branch is behind its base",
      ctx.facts.mergeability,
      (m) => {
        const decision = decideBaseDrift({
          behindBase: m.behindBase,
          policy: ctx.config.sync.policy,
          requireUpToDate: ctx.config.sync.requireUpToDate,
          strategy: ctx.config.strategy,
          at: "gate",
        });
        switch (decision.kind) {
          case "proceed":
            return null;
          case "update-branch":
            return refusal(ctx, "up-to-date", "behind-base", "route", {
              routeTo: "run.update-branch",
            });
          case "leave":
          case "require-human":
            return refusal(ctx, "up-to-date", "behind-base-human", "refuse", {
              say: {
                what: NOT_MERGED,
                why: "The branch is behind its base, and the configuration does not let Hail update it.",
                actions: ["Merge the base branch into this branch (do not rebase), then push."],
              },
            });
          case "unknown":
            return refusal(ctx, "up-to-date", "base-drift-unknown", "refuse", {
              say: {
                what: NOT_MERGED,
                why: "Hail could not establish whether the branch contains the latest base commit, and the merge needs it to.",
                actions: ["Check the code host's status, then ask for a retry."],
              },
            });
        }
      },
    ),
};

/** No budget stop is in force for the thread. */
export const budget: MergePrecondition = {
  id: "budget",
  check: (ctx) =>
    need(ctx, "budget", "the budget state", ctx.facts.budget, (b) =>
      b.stopped
        ? refusal(ctx, "budget", "budget-stopped", "refuse", {
            say: {
              what: NOT_MERGED,
              why: "This pull request was stopped because a budget ran out.",
              actions: ["Raise the budget or resume the pull request, then ask for a retry."],
            },
          })
        : null,
    ),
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
              "Push a fix, or ask for a retry if the queue failure had nothing to do with this change.",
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
