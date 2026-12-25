/**
 * Merge preconditions about consent, the pull request, and what was reviewed
 * and verified for the expected head.
 */
import type { MergePrecondition } from "./refusal.js";
import { need, NOT_MERGED, parkUntil, refusal } from "./refusal.js";

/** Consent and author trust. Fails closed and silently: without consent nothing is done or said. */
export const consent: MergePrecondition = {
  id: "consent",
  check(ctx) {
    const read = ctx.facts.consent;
    // Fail closed and quietly: without consent Hail does nothing, which includes posting.
    if (!read.ok) return refusal(ctx, "consent", "consent-unreadable", "skip");
    if (!read.value.authorTrusted) return refusal(ctx, "consent", "author-not-trusted", "skip");
    if (!read.value.granted) return refusal(ctx, "consent", "no-consent", "skip");
    return null;
  },
};

/**
 * A pull request that is already merged or closed needs no decision. Checked
 * before consent so the answer for a finished pull request is "already
 * merged", not "no consent" (the opt-in is often removed at merge). It only
 * ever ends quietly, so nothing is done or said without consent; a pull
 * request that cannot be read is left to the conditions that follow.
 */
export const settled: MergePrecondition = {
  id: "settled",
  check(ctx) {
    const read = ctx.facts.pr;
    if (!read.ok) return null;
    if (read.value.state === "merged")
      return refusal(ctx, "pull-request", "already-merged", "skip");
    if (read.value.state === "closed") return refusal(ctx, "pull-request", "closed", "skip");
    return null;
  },
};

/** The pull request is open and its head is still the expected one. */
export const pullRequest: MergePrecondition = {
  id: "pull-request",
  check(ctx) {
    if (ctx.facts.expectedHead === "") {
      return refusal(ctx, "pull-request", "head-unknown", "refuse", {
        say: {
          what: NOT_MERGED,
          why: "The merge was requested without naming the commit that was reviewed.",
          actions: ["Ask for a retry; Hail evaluates the pull request again from the start."],
        },
      });
    }
    return need(ctx, "pull-request", "the pull request", ctx.facts.pr, (pr) => {
      if (pr.state === "merged") return refusal(ctx, "pull-request", "already-merged", "skip");
      if (pr.state === "closed") return refusal(ctx, "pull-request", "closed", "skip");
      // A new head gets its own review and its own gate; this decision is void.
      if (pr.headSha !== ctx.facts.expectedHead)
        return refusal(ctx, "pull-request", "head-moved", "skip");
      return null;
    });
  },
};

/** The operator has not stopped all merging. */
export const killSwitch: MergePrecondition = {
  id: "kill-switch",
  check: (ctx) =>
    need(ctx, "kill-switch", "the global stop setting", ctx.facts.killSwitch, (on) =>
      on
        ? refusal(ctx, "kill-switch", "kill-switch", "refuse", {
            say: {
              what: NOT_MERGED,
              why: "An operator has stopped all merging by this Hail installation.",
              actions: [
                "Ask the operator to lift the stop, then ask for a retry.",
                "Or merge by hand.",
              ],
            },
          })
        : null,
    ),
};

/** No hold marker is in force. */
export const hold: MergePrecondition = {
  id: "hold",
  check: (ctx) =>
    need(ctx, "hold", "the hold markers in the description", ctx.facts.holds, (holds) =>
      holds.length > 0
        ? refusal(ctx, "hold", "hold", "refuse", {
            say: {
              what: NOT_MERGED,
              why: `The description carries ${String(holds.length)} merge hold(s).`,
              actions: ["Remove the hold from the description when the pull request may merge."],
            },
          })
        : null,
    ),
};

/** A passing review is recorded for exactly the expected head. */
export const review: MergePrecondition = {
  id: "review",
  check: (ctx) =>
    need(ctx, "review", "the stored review verdict", ctx.facts.review, (verdict) => {
      if (verdict === null) {
        return refusal(ctx, "review", "review-missing", "route", {
          routeTo: "run.internal-review",
        });
      }
      // A verdict applies only to the commit it names.
      if (verdict.headSha !== ctx.facts.expectedHead) {
        return refusal(ctx, "review", "review-stale", "route", { routeTo: "run.internal-review" });
      }
      if (verdict.verdict !== "pass") {
        return refusal(ctx, "review", "review-changes", "refuse", {
          say: {
            what: NOT_MERGED,
            why: "The review of this commit asked for changes.",
            actions: ["Address the review findings and push; the new commit is reviewed again."],
          },
        });
      }
      return null;
    }),
};

/**
 * The external reviewer chain, when configured, approved exactly the expected
 * head. Whether one is configured comes from the configuration, never from
 * the facts: with a chain configured, "no answer on record" routes to the
 * external review instead of passing.
 */
export const external: MergePrecondition = {
  id: "external-review",
  check(ctx) {
    if (!ctx.config.externalReviewRequired) return null;
    return need(
      ctx,
      "external-review",
      "the external reviewers' answer",
      ctx.facts.external,
      (answer) => {
        if (answer === null) {
          return refusal(ctx, "external-review", "external-missing", "route", {
            routeTo: "run.external-review",
          });
        }
        switch (answer.kind) {
          case "waiting":
            return parkUntil(
              ctx,
              "external-review",
              "external-waiting",
              ctx.config.externalWaitMs,
              {
                what: "The pull request is waiting and has not been merged.",
                why: "The external reviewers have not answered for this commit within the configured wait.",
                actions: [
                  "Ask the external reviewer again, or check that it is installed and running.",
                  "Ask for a retry once it has answered.",
                ],
              },
            );
          case "stalled":
            return refusal(ctx, "external-review", "external-stalled", "refuse", {
              say: {
                what: NOT_MERGED,
                why: "The external review can no longer complete without action.",
                actions: ["Ask the external reviewer again, or change the reviewer configuration."],
              },
            });
          case "approved":
          case "changes":
            if (answer.at !== ctx.facts.expectedHead) {
              return refusal(ctx, "external-review", "external-stale", "route", {
                routeTo: "run.external-review",
              });
            }
            if (answer.kind === "approved") return null;
            return refusal(ctx, "external-review", "external-changes", "refuse", {
              say: {
                what: NOT_MERGED,
                why: "An external reviewer asked for changes on this commit.",
                actions: ["Address the external findings and push."],
              },
            });
        }
      },
    );
  },
};

/** No review thread is unresolved. */
export const threads: MergePrecondition = {
  id: "threads",
  check: (ctx) =>
    need(ctx, "threads", "the review threads", ctx.facts.unresolvedThreads, (open) => {
      if (open === 0) return null;
      const counted = Number.isSafeInteger(open) && open > 0;
      return refusal(ctx, "threads", "threads-unresolved", "refuse", {
        say: {
          what: NOT_MERGED,
          why: counted
            ? `${String(open)} review thread(s) are unresolved.`
            : "The number of unresolved review threads could not be established.",
          actions: ["Answer and resolve the open review threads."],
        },
      });
    }),
};

/** The checks verdict is green and is for the expected head. */
export const checks: MergePrecondition = {
  id: "checks",
  check(ctx) {
    const verdict = ctx.facts.checks;
    // Checks must be for the current head: a verdict for another commit says nothing.
    if (verdict.head !== ctx.facts.expectedHead) {
      return refusal(ctx, "checks", "checks-wrong-head", "retry");
    }
    switch (verdict.verdict) {
      case "green":
        return null;
      case "pending":
        return parkUntil(ctx, "checks", "checks-pending", ctx.config.checksWaitMs, {
          what: "The pull request is waiting and has not been merged.",
          why: "Required checks on this commit did not finish within the configured wait.",
          actions: [
            "Look at the checks that are still running or queued; re-run or cancel a stuck one.",
            "Hail continues by itself when the checks report.",
          ],
        });
      case "missing":
        if (verdict.reason === "required-unbound") {
          // Waiting cannot fix this: it is a configuration problem.
          return refusal(ctx, "checks", "required-unbound", "refuse", {
            say: {
              what: NOT_MERGED,
              why: "A required check does not name the system that must produce it, so no result can be accepted for it.",
              actions: [
                "Ask the operator to bind each required check to its producer in the checks configuration.",
              ],
            },
          });
        }
        return parkUntil(ctx, "checks", "checks-missing", ctx.config.checksWaitMs, {
          what: "The pull request is waiting and has not been merged.",
          why: "A required check never reported for this commit within the configured wait.",
          actions: [
            "Check that the required checks are triggered for this branch, or correct the list of required checks.",
            "Hail continues by itself when the checks report.",
          ],
        });
      case "red":
        return refusal(ctx, "checks", "checks-red", "refuse", {
          say: {
            what: NOT_MERGED,
            why: `${String(verdict.failing.length)} required check(s) are failing on this commit.`,
            actions: [
              "Fix the failing checks and push, or re-run them if the failure is not in the code.",
            ],
          },
        });
      case "unreadable":
        // A rate limit or a transient failure passes by itself: retry, say nothing.
        if (verdict.transient === true) return refusal(ctx, "checks", "checks-transient", "retry");
        return refusal(ctx, "checks", "checks-unreadable", "refuse", {
          say: {
            what: NOT_MERGED,
            why: "The checks for this commit could not be read, so they do not count as passed.",
            actions: [
              "Check the code host's status and the bot's permissions, then ask for a retry.",
            ],
          },
        });
    }
  },
};

/** The security scan of the expected head found no secret and no vulnerability above policy. */
export const security: MergePrecondition = {
  id: "security",
  check: (ctx) =>
    need(ctx, "security", "the security scan result", ctx.facts.security, (scan) => {
      if (scan.headSha !== ctx.facts.expectedHead) {
        return refusal(ctx, "security", "security-stale", "retry");
      }
      if (!scan.secretsClean) {
        return refusal(ctx, "security", "secrets-found", "refuse", {
          say: {
            what: NOT_MERGED,
            why: "The secret scan found something that looks like a credential in this pull request.",
            actions: [
              "Remove the value from the change and rotate the credential if it was real.",
              "If it is a false positive, add an allow-list entry on the base branch.",
            ],
          },
        });
      }
      if (!scan.vulnsWithinPolicy) {
        return refusal(ctx, "security", "vulnerabilities", "refuse", {
          say: {
            what: NOT_MERGED,
            why: "This pull request introduces a known vulnerability above the configured severity.",
            actions: ["Update or replace the affected dependency."],
          },
        });
      }
      return null;
    }),
};
