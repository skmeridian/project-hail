/** What the fix step says when the host's checks gave no answer about a fix. */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { NoticeContext } from "../notices.js";
import type { CheckObstacle, CheckRun } from "./fixPorts.js";
import { stopNotice, stopWith } from "./shared.js";

/** A run of the checks that says nothing against the fix and does not let it pass either. */
export type NoAnswer = Extract<CheckRun, { kind: "unknown" | "undecided" | "not-the-fix" }>;

/** Why a command gave no answer. */
const OBSTACLE: Readonly<Record<CheckObstacle, string>> = {
  "not-started": "could not be started",
  stopped: "did not finish within its limits",
  "setup-failed": "is a setup command and failed",
  "link-leads-out":
    "was not run, because the commit holds a symbolic link that leads out of the repository",
  "out-of-time": "did not finish in the time for this comparison (checks.recheck_timeout)",
};

const REPAIR = "Repair the command (checks.setup, checks.commands) or the host it runs on.";

/**
 * Whether a round that ended so is no attempt of the fixer: the host could
 * not judge its commit, and that was not the commit's doing. A link that
 * leads out is part of the commit, so it is the one exception.
 */
export function isNoAttempt(checks: NoAnswer): boolean {
  return checks.kind !== "unknown" || checks.why !== "link-leads-out";
}

/** The one stop for a fix the checks could not judge. The work is kept, and nothing blames the fixer. */
export function noAnswerStop(checks: NoAnswer, at: NoticeContext): OutcomeWithFollowUps {
  switch (checks.kind) {
    case "unknown": {
      const { name, why } = checks;
      const notice = stopNotice(
        "fix-rejected",
        at,
        {
          reason: "checks-not-run",
          what: "The fix could not be checked, so it was not pushed.",
          why: `The configured command "${name}" ${OBSTACLE[why]}. The fix could not be checked, so it was not pushed; this says nothing about the fix itself.`,
        },
        [
          why === "link-leads-out"
            ? "Remove the link from the branch, or let it point to a path inside the repository."
            : REPAIR,
        ],
      );
      return stopWith(notice, "the checks could not be run; nothing was pushed");
    }
    case "not-the-fix": {
      const notice = stopNotice(
        "fix-rejected",
        at,
        {
          reason: "check-fails-without-fix",
          what: "A check fails without the fix too, so the fix was not pushed.",
          why: `The configured command "${checks.name}" failed twice with the fix and also fails on the commit the fix started from. The host sees only that the command failed, not which test, so it cannot tell whether the fix adds a failure of its own.`,
        },
        [`Repair what makes "${checks.name}" fail without the fix, here or on the base branch.`],
      );
      return stopWith(notice, "a check fails without the fix too; nothing was pushed");
    }
    case "undecided": {
      const { name, obstacle } = checks;
      const notice = stopNotice(
        "fix-rejected",
        at,
        {
          reason: "check-not-compared",
          what: "A check failed, and whose failure it is could not be found out, so the fix was not pushed.",
          why: `The configured command "${name}" failed with the fix. The host then runs it again, and once more without the fix. That gave no answer: the command "${obstacle.name}" ${OBSTACLE[obstacle.why]}. This says nothing about the fix itself.`,
        },
        [obstacle.why === "out-of-time" ? "Raise checks.recheck_timeout." : REPAIR],
      );
      return stopWith(notice, "a failed check could not be compared; nothing was pushed");
    }
  }
}
