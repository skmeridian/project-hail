/** What the fix step says when the host's checks gave no answer about a fix. */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { NoticeContext } from "../notices.js";
import { guardOutbound } from "../outboundGuard.js";
import type { CheckNotes, CheckObstacle, CheckRun, CommandTests, TestNames } from "./fixPorts.js";
import type { AgentStepSettings } from "./ports.js";
import { stopNotice, stopWith } from "./shared.js";

/** A run of the checks that says nothing against the fix and does not let it pass either. */
export type NoAnswer = Extract<
  CheckRun,
  { kind: "unknown" | "undecided" | "not-the-fix" | "held" }
>;

/** Names of tests that are written into one text, at most. */
const SHOWN = 10;

/** Tests by name, for a line of text: the first ones, and how many more there are. Untrusted names. */
export function testNames({ names, count }: TestNames): string {
  const shown = names.slice(0, SHOWN);
  const more = count - shown.length;
  return `${shown.map((name) => JSON.stringify(name)).join(", ")}${more > 0 ? `, and ${String(more)} more` : ""}`;
}

const plural = (count: number): string => `${String(count)} test${count === 1 ? "" : "s"}`;

/**
 * What the summary of a fix says about checks that failed and did not hold it
 * back. The names of tests come from the pull request's code, so they pass the
 * outbound guard.
 */
export function checkNotes(
  { unstable = [], unstableTests = [], old = [], unreliable = [] }: CheckNotes,
  { commandTags }: Pick<AgentStepSettings, "commandTags">,
): string[] {
  const lines = (tests: readonly CommandTests[]): string[] =>
    tests.map((one) => {
      const guard = { origin: "untrusted" as const, maxChars: 2_000, commandTags };
      const names = guardOutbound(testNames(one), guard).text;
      return `- ${JSON.stringify(one.command)}: ${plural(one.count)}. ${names}`;
    });
  const listed = (intro: string, tests: readonly CommandTests[]): string[] =>
    tests.length === 0 ? [] : ["", intro, ...lines(tests)];
  return [
    ...(unstable.length === 0
      ? []
      : [
          "",
          `Failed first and passed when run again on the same commit, so not reliable: ${unstable.map((name) => JSON.stringify(name)).join(", ")}`,
          ...lines(unstableTests),
        ]),
    ...listed(
      `These tests fail, and they fail without the fix too${unreliable.length === 0 ? ". It adds no failure" : ""}:`,
      old,
    ),
    ...listed(
      "Failed once and passed once with this fix, and did not fail without it, so the fix may have made them unreliable:",
      unreliable,
    ),
  ];
}

/** Why a command gave no answer. */
const OBSTACLE: Readonly<Record<CheckObstacle, string>> = {
  "not-started": "could not be started",
  stopped: "did not finish within its limits",
  "setup-failed": "is a setup command and failed",
  "link-leads-out":
    "was not run, because the commit holds a symbolic link that leads out of the repository",
  "out-of-time": "did not finish in the time for this comparison (checks.recheck_timeout)",
  unstable: "passed on this commit before and failed when it ran again",
  "tests-unstable": "failed twice, and no test failed both times",
  "tests-unclear": "fails without the fix too, and its reports do not explain every failure",
  "tests-missing": "reports tests that pass without the fix and did not run with it",
};

/** What a person can do about a comparison without an answer. */
function actionFor({ name, why }: { readonly name: string; readonly why: CheckObstacle }): string {
  switch (why) {
    case "out-of-time":
      return "Raise checks.recheck_timeout.";
    case "unstable":
      return `Make "${name}" reliable: it does not always give the same answer for the same commit.`;
    case "tests-unstable":
      return `Make the tests of "${name}" reliable: they do not always give the same answer for the same commit.`;
    case "tests-unclear":
      return `Look at the output of "${name}" for a failure that belongs to no test, such as an error of a whole file or a coverage limit, and at whether it writes its report.`;
    case "tests-missing":
      return `Look at which tests "${name}" runs with the fix and which without it.`;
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
 * failed gave its answer, whatever its tests say about whose failure it is:
 * none of that is the host's fault. A fix that makes a test hang ends at the
 * time limit and counts as one all the same, because the host cannot tell; so
 * whoever gives such rounds back has to cap them per commit.
 */
export function isHostFault(checks: NoAnswer): boolean {
  if (checks.kind === "not-the-fix" || checks.kind === "held") return false;
  const why = checks.kind === "unknown" ? checks.why : checks.obstacle.why;
  return ![
    "link-leads-out",
    "unstable",
    "tests-unstable",
    "tests-missing",
    "tests-unclear",
  ].includes(why);
}

/** The names of the commands whose tests fail without the change too. */
const commandsOf = (old: readonly CommandTests[]): string =>
  old.map(({ command }) => `"${command}"`).join(", ");

const onBaseToo = (failing: string): { readonly reason: string; readonly why: string } => ({
  reason: "check-fails-on-base",
  why: `${failing} on the merge the agent made, and on the base branch too. So the merge may be right: repair the base branch first, and then ask for a retry.`,
});

/**
 * Why a merge that an agent had a part in is not pushed after its checks, in
 * the host's words and never with what a command printed. Null when it may be:
 * everything passed, or no command is configured. Pure.
 *
 * `checks` compared a failed command with the commit of the base branch that
 * was merged. A failure that is there too stops the push all the same, because
 * no test proves the agent's work, but a person repairs another branch then.
 * The pull request before the merge is not looked at, so a command that passes
 * on the base may have failed there already: nothing blames the merge alone.
 */
export function mergeCheckFailure(
  checks: CheckRun,
): { readonly reason: string; readonly why: string } | null {
  switch (checks.kind) {
    case "none":
      return null;
    case "passed":
      return checks.old === undefined || checks.old.length === 0
        ? null
        : onBaseToo(`Tests of ${commandsOf(checks.old)} fail`);
    case "held":
      return onBaseToo(`Tests of ${commandsOf(checks.old)} fail`);
    case "not-the-fix":
      return onBaseToo(`The configured command "${checks.name}" fails`);
    case "failed":
      return {
        reason: "check-failed",
        why: `The configured command "${checks.name}" fails with the merge the agent made and passes on the base branch. The cause is the merge or this pull request's own change.`,
      };
    case "undecided": {
      const { name, obstacle } = checks;
      const why = `The configured command "${name}" failed on the merge the agent made. Whether it fails on the base branch too could not be found out: "${obstacle.name}" ${OBSTACLE[obstacle.why]}. ${actionFor(obstacle)}`;
      return { reason: "check-failed", why };
    }
    case "unknown": {
      const why = `The configured command "${checks.name}" ${OBSTACLE[checks.why]}. This says nothing about the merge itself. ${actionFor(checks)}`;
      return { reason: "checks-not-run", why };
    }
  }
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
          why: `The configured command "${checks.name}" failed twice with the fix and also fails on the commit the fix started from. The host cannot see which tests failed, so it cannot tell whether the fix adds a failure of its own.`,
        },
        [
          `Repair what makes "${checks.name}" fail without the fix, here or on the base branch.`,
          `Or let "${checks.name}" write a report of its tests (\`report\` in checks.commands), so that the host can compare them.`,
        ],
      );
      return stopWith(notice, "a check fails without the fix too; nothing was pushed");
    }
    case "held": {
      const { why, old } = checks;
      const commands = old.map(({ command }) => `"${command}"`).join(", ");
      const failed = `Every test that fails with the fix fails without it too (${old.map(({ command, count }) => `"${command}": ${plural(count)}`).join(", ")}).`;
      const repair = `Repair what makes ${commands} fail without the fix, here or on the base branch.`;
      const notice = stopNotice(
        "fix-rejected",
        at,
        why === "wait"
          ? {
              reason: "known-failures-wait",
              what: "Tests fail without the fix too, so the fix waits for a person.",
              why: `${failed} This repository does not let Hail push such a fix by itself (checks.known_failures).`,
            }
          : {
              reason: "fix-test-not-seen",
              what: "Tests fail without the fix too, and the fix is not proved, so it was not pushed.",
              why: `${failed} Hail pushes such a fix only when the test of every fixed finding ran and passed, and no report shows that.`,
            },
        [repair],
      );
      return stopWith(notice, "tests fail without the fix too; nothing was pushed");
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
