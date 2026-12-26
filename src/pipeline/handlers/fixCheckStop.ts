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
  unstable: "passed on this commit before and failed when it ran again",
};

/** What a person can do about a comparison without an answer. */
function actionFor({ name, why }: { readonly name: string; readonly why: CheckObstacle }): string {
  switch (why) {
    case "out-of-time":
      return "Raise checks.recheck_timeout.";
    case "unstable":
      return `Make "${name}" reliable: it does not always give the same answer for the same commit.`;
    case "link-leads-out":
      return "Remove the link from the branch, or let it point to a path inside the repository.";
    case "not-started":
    case "stopped":
    case "setup-failed":
      return REPAIR;
  }
}

const REPAIR = "Repair the command (checks.setup, checks.commands) or the host it runs on.";

/**
 * Whether the host could not check the commit for a reason of its own: a
 * command did not start or was stopped, the setup failed, or the time was
 * over. A link that leads out is content of a commit, and a command that
 * failed gave its answer, whether without the fix too or only now and then:
 * none of that is the host's fault. A fix that makes a test hang ends at the
 * time limit and counts as one all the same, because the host cannot tell; so
 * whoever gives such rounds back has to cap them per commit.
 */
export function isHostFault(checks: NoAnswer): boolean {
  if (checks.kind === "not-the-fix") return false;
  const why = checks.kind === "unknown" ? checks.why : checks.obstacle.why;
  return why !== "link-leads-out" && why !== "unstable";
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
        [actionFor(checks)],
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
          why: `The configured command "${name}" failed with the fix. The host then runs everything up to it again, and after that without the fix. That gave no answer: the command "${obstacle.name}" ${OBSTACLE[obstacle.why]}. This says nothing about the fix itself.`,
        },
        [actionFor(obstacle)],
      );
      return stopWith(notice, "a failed check could not be compared; nothing was pushed");
    }
  }
}
