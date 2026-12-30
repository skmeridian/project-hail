/**
 * Who has the next move. `nobody`: Hail or another machine goes on by itself.
 * `author`: whoever changes the pull request. `maintainer`: whoever may
 * approve, merge and give Hail commands. `operator`: whoever runs Hail.
 */
export type WhoActs = "nobody" | "author" | "maintainer" | "operator";

/** A reason code in words. */
export interface Explained {
  readonly who: WhoActs;
  /** One plain sentence, fixed by Hail. It holds no text of a pull request. */
  readonly sentence: string;
  /** False: this version has no sentence for the code, and `sentence` says so. */
  readonly known: boolean;
}

/** What waits for a machine, or tells how a step ended. */
const NOBODY: Readonly<Record<string, string>> = {
  "build-agent-failed": "The builder crashed or ran out of time.",
  "build-agent-interrupted": "The builder was not available. Hail tries again soon.",
  "build-unchecked": "A build check could not be read. Hail waits ten minutes and checks again.",
  "build-interrupted": "The worker stopped during a build. Hail tries the saved answer again.",
  "build-saved": "The build result is saved. Hail opens its pull request next.",
  "build-base-moved": "A named file changed on the base. Hail plans again and builds on the tip.",
  "build-base-conflict":
    "The base branch keeps changing the same lines. A person has to decide how to go on.",
  "build-branch-names-used":
    "Hail found no free branch name. Remove its old branches, then set the build label again.",
  "build-branch-taken":
    "Another change is on Hail's branch. Remove that branch, then set the build label again.",
  "build-checks-failed": "The repository's own checks do not pass with the change.",
  "build-checks-unread": "The repository's own checks could not be carried out. Hail tries again.",
  "build-no-commit": "The builder says that it built the change, but no file changed.",
  "build-no-usable-answer": "The builder gave no answer that Hail can read.",
  "build-not-proven": "No test fails without the change and passes with it.",
  "build-over-limit": "The change is larger than one pull request may be.",
  "build-paths-unread": "The changed files could not be read. Hail tries again.",
  "build-policy-refused": "Hail's rules for what it may push refuse the change.",
  "build-scan-incomplete":
    "The secret scan could not read all of the change, so it was thrown away.",
  "build-secret-found":
    "The change holds something that looks like a secret, so it was thrown away.",
  "build-size-unread": "The size of the change could not be read. Hail tries again.",
  "build-work-too-large": "The work is too large to be kept.",
  "build-attempts-used": "Every attempt for this issue is used up.",
  "build-base-unread": "The base branch could not be read. Hail looks again.",
  "build-building": "The issue is being built.",
  "build-disabled": "Building is off for this repository.",
  "build-done": "The build of this issue is done.",
  "build-failure-repeated": "The same failure happened twice in a row.",
  "build-has-pull-request": "The issue already has an open pull request.",
  "build-held": "The issue is on hold.",
  "build-label-gone": "The build label is no longer on the issue.",
  "build-new-round": "A new label starts a new round.",
  "build-no-agent": "No agent may plan this issue as Hail is set up. Hail tries again in an hour.",
  "build-no-budget": "The budget leaves no room to plan this issue. Hail tries again in an hour.",
  "build-no-room": "A build is running, or the limit of open pull requests is reached.",
  "build-no-usable-plan": "The planner gave no answer that Hail can read.",
  "build-not-a-part": "Hail did not create this part of a split.",
  "build-not-next": "Another issue is first in line.",
  "build-not-opted-in": "A maintainer has to set the build label.",
  "build-not-startable": "The issue cannot start yet.",
  "build-open": "The pull request is open.",
  "build-no-place": "The pull request limit is full. Hail will look again soon.",
  "build-open-count-unread":
    "The number of open pull requests could not be read. Hail will look again.",
  "build-opening": "The pull request is being opened.",
  "build-publish": "The saved change is ready to publish.",
  "build-merged": "The pull request for this issue was merged.",
  "build-merged-elsewhere":
    "The pull request was merged into a branch other than the default branch.",
  "build-pull-refused":
    "The code host refused to open the pull request. A person can check the branch and its rules.",
  "build-plan-outdated": "The issue text changed after the plan was made. Hail plans again.",
  "build-pull-closed":
    "The pull request of this issue was closed. Set the build label again for a new one.",
  "build-pull-gone": "The pull request is not there any more.",
  "build-pull-goes-on":
    "The issue was closed or lost its build label, but its pull request is open and goes on.",
  "build-pull-reopened":
    "The pull request was opened again, but its split has ended, so Hail does not go on with it.",
  "build-merge-unread":
    "The part before is merged, but the default branch does not show that yet. Hail looks again.",
  "build-push-refused":
    "Hail's push rules refused the saved change. A person can review the rules and change.",
  "build-push-denied":
    "The code host refused the push. A person can check the repository's push rules.",
  "build-result-lost": "The saved change is missing. Set the build label again to build it anew.",
  "build-closes-other-issues":
    "The pull request would close other issues than this one. A person has to look at it.",
  "build-pull-declined":
    "A person took Hail's label off the pull request, or stopped it. Hail leaves it alone.",
  "build-opening-stuck":
    "Opening the pull request took too long. A person can check its branch and pull request.",
  "build-opted-in": "A maintainer asked Hail to build this issue.",
  "build-parent-gone": "The build label of the parent issue was removed.",
  "build-parent-closed": "The parent issue closed before this child had a pull request.",
  "build-parent-not-opted-in": "The parent build label was not set by a maintainer.",
  "build-look-failed": "Planning failed for a reason that a repetition did not cure.",
  "build-paused": "Planning was put back and goes on by itself.",
  "build-plan-unusable": "The plan does not fit the files of the repository.",
  "build-planned": "The checked plan is ready to be built.",
  "build-plan-approval": "Planning is waiting for approval of this plan.",
  "build-planner-failed": "The planner crashed or ran out of time.",
  "build-planner-interrupted": "The planner was not available. Hail tries again soon.",
  "build-row-moved": "The issue changed meanwhile. Hail looks again.",
  "build-split-approval": "Planning is waiting for approval before splitting the plan.",
  "build-split-proposed": "The plan's parts are proposed for a person to review.",
  "build-protected-path": "Planning stopped because the change touches a protected path.",
  "build-already-done": "The checked evidence shows that the work is already done.",
  "build-needs-approval": "Planning is waiting for a person to resolve a concern.",
  "build-plan-unclear": "Planning is waiting for a person to clarify the issue.",
  "build-part-too-big":
    "This part is too large for one pull request and needs a person's decision.",
  "build-parts-at-work": "The new label waits until the parts of the earlier split are finished.",
  "build-plan": "It is this issue's turn to be planned.",
  "build-question": "The issue waits for the answer of a person.",
  "build-rank-unread": "The place of the issue could not be read.",
  "build-ready": "The plan is ready to be built.",
  "build-retry-later": "The next attempt is not due yet.",
  "build-split": "The parts of the issue are being built.",
  "build-split-created":
    "The issue is too big for one pull request, so it is built in parts, one after the other.",
  "build-part-waiting": "This part of a bigger issue waits for its turn.",
  "build-stopped": "The build of this issue was stopped.",
  "build-split-unsupported":
    "This issue is too big for one pull request, and Hail cannot create its parts on this code host.",
  "build-split-paused": "The parent issue is read again before the next part is created.",
  "build-part-missing": "The issue of a part is gone, so the parts behind it do not start.",
  "build-part-row-conflict":
    "The issue of a part is already used for something else, so the split stopped.",
  "build-part-stopped": "One part of the issue stopped, so the parts behind it do not start.",
  "build-split-done": "Every part of this issue is done.",
  "build-text-changed": "The issue text changed after the label, so a new label is needed.",
  "build-unsupported": "This code host cannot be asked about issues.",
  "issue-absent": "The issue is gone.",
  "issue-closed": "The issue is closed.",
  "issue-facts-unread": "Something about the issue could not be read, so Hail looks again.",
  "issue-is-pull": "This number is a pull request, not an issue.",
  "issue-repository-moved": "The repository's name belongs to another repository now.",
  "issue-repository-unknown": "The job of an issue does not name its repository.",
  "issue-unreadable": "The issue could not be read, so Hail looks again.",
  "account-busy": "Hail waits for a free place in the account of the AI agent.",
  "all-carried": "Hail looked at every open pull request, and none had lost its work.",
  already: "The notice about this stop had been posted before.",
  "already-armed": "The code host already has the order to merge it.",
  "already-merged": "It was merged already.",
  "already-queued": "It is in the merge queue already.",
  "already-shadowed": "The fix for this commit was already made in shadow mode.",
  "base-changed": "The pull request got another base branch. Hail checks it again.",
  "base-drift-unknown": "Hail does not know yet whether the branch has the newest base commit.",
  "behind-base": "The branch lacks commits from its base. Hail updates it.",
  "branch-updated": "Hail merged the base branch into the branch.",
  "branch-head-differs":
    "The existing build branch does not match the saved result commit. Hail stopped for a person to inspect it.",
  "checks-green": "The required checks passed.",
  "checks-not-reported": "A required check has not reported yet.",
  "checks-pending": "Required checks are still running.",
  "checks-reported": "The checks reported, and Hail looks again.",
  "checks-rerun": "Hail asked for the failed checks to run again.",
  "checks-transient": "The required checks could not be read just now. Hail tries again.",
  "checks-unreadable": "The state of the required checks could not be read. Hail tries again.",
  "checks-wrong-head": "The result of the checks is for another commit. Hail reads it again.",
  "ci-scripts-pending": "Hail waits for the scan of the scripts that CI runs.",
  clean: "The review found nothing.",
  "comment-gone": "The comment with the command was deleted.",
  "command-role-unread":
    "The role of an account that switched Hail on or off in a comment could not be read. Hail asks again.",
  "contains-base": "The branch already holds everything of its base branch.",
  "decline-rejected": "The fixer declined a finding without a reason that counts.",
  "drift-leave": "The rules of this repository leave the branch as it is.",
  "drift-proceed": "The branch needs no update.",
  "drift-unknown": "Whether the branch is behind its base branch is not known yet.",
  "duplicate-command": "This command had already run.",
  "external-agent-approved": "The external AI reviewer approved this commit.",
  "external-agent-changes": "The external AI reviewer asks for changes.",
  "external-agent-declined": "There is no usable review by the external AI reviewer.",
  "external-agent-unavailable": "The external AI reviewer could not run.",
  "external-changes": "An external reviewer asks for changes. Hail goes on to fix them.",
  "external-declined": "The findings of the external reviewer were declined.",
  "external-missing": "The external review of this commit has not been asked for yet.",
  "external-no-late-findings": "No external findings came after the wait for them.",
  "external-pending": "Hail waits for the external review of this commit.",
  "external-stale": "The external approval is for an older commit. Hail asks again.",
  "external-unreadable": "The answer of the external reviewer could not be read.",
  "findings-open": "The review has open findings, and a fix is due.",
  "fix-answered": "The fixer answered the findings without a change.",
  "fix-pushed": "Hail pushed a fix.",
  "fix-shadowed": "A fix was made in shadow mode. It was not pushed.",
  "fix-unusable-retry": "The fixer gave no usable answer. Hail tries again.",
  "facts-changed":
    "Something changed right before the merge, so Hail looks at every condition again.",
  "facts-changed-often": "Something changed right before the merge each time.",
  "gate-pass": "Every condition for the merge holds.",
  granted: "The pull request is opted in.",
  "head-moved": "A new commit arrived, and Hail works on that one.",
  "hold-cleared": "The hold was lifted before Hail said that it was in force.",
  "hold-lifted": "The hold was lifted before Hail reminded anybody of it.",
  "hold-reminder": "Hail reminded people once of a hold that still stands.",
  "in-merge-queue": "It is in the merge queue, so Hail does not update the branch.",
  "instruction-pending": "A new instruction came after the review. Hail works on it.",
  "kill-switch-off": "Merging was allowed again.",
  "kind-retired": "The step is of a kind that this version of Hail no longer has.",
  "last-pusher-unknown": "Nobody can tell yet who pushed this commit, so approvals cannot count.",
  lifted: "The stop was lifted.",
  measured: "The size of the change was measured.",
  "merge-already-done": "The merge of this commit was already handled.",
  "merge-armed": "Hail asked the code host to merge as soon as its rules are met.",
  "merge-enqueued": "Hail put it into the merge queue.",
  "merge-merged": "Hail merged it.",
  "merge-queue-closed": "The pull request was closed while it was in the merge queue.",
  "merge-queue-unknown": "The state of the merge queue is not known. Hail looks again.",
  "merge-queued": "It is in the merge queue.",
  "merge-shadowed": "Hail would have merged it. In shadow mode it did not.",
  "merge-turn": "Another pull request for the same base branch goes first.",
  "not-now":
    "A person said that it is not to be merged now. It goes on when somebody changes that on the website.",
  "merge-turn-over": "It held others back for too long, so the next pull request goes first.",
  "mergeability-unknown": "The code host is still computing whether it can be merged.",
  "merge-mode": "The setting for how Hail merges here changed.",
  "merge-waited": "The merge had to wait behind other requests, so Hail checks everything again.",
  "merge-waited-often": "The merge had to wait too long behind other requests each time.",
  merged: "It was merged.",
  "new-comments": "New comments came, and Hail reads them before it goes on.",
  "no-change": "The fixer pushed nothing, and findings of this commit stay open.",
  "no-check": "Hail published no check at this commit.",
  "no-checks-allowed": "No checks are required, and the settings allow that.",
  "no-answer": "The planner returned no usable answer for this issue.",
  "no-comment": "There was no comment to read.",
  "no-conflict": "The conflict is gone.",
  "no-hold": "The step named no hold, so nobody was reminded.",
  "no-push": "The work was not pushed.",
  "no-repository": "The step named no repository, so nothing was done.",
  "no-review-at-head": "The review of this commit is still to come.",
  "no-thread": "The event belonged to no pull request.",
  "no-verdict-at-head": "There is no review of this commit yet.",
  "not-a-command": "The comment held no command.",
  "not-available-for-an-unpushed-commit":
    "This cannot be known in shadow mode, because the fix was not pushed.",
  "not-measured-yet": "The size of the change is not measured yet.",
  "not-published": "Hail publishes no check in this repository.",
  "not-visible-yet": "The code host does not show the merge yet. Hail looks again.",
  "nothing-to-fix": "There was nothing to fix.",
  "nothing-to-scan": "No security scan was needed.",
  "outside-window": "Merging is allowed only at set times. Hail waits for the next one.",
  "ownership-lost": "Another worker took over the repository and goes on.",
  "pause-cleared": "A pause was ended, and the work goes on.",
  posted: "The notice was posted.",
  "queue-look": "Hail looks at the merge queue again.",
  "queue-rerun": "Checks of the merge queue run again.",
  "queued-twin": "The same work was already queued.",
  "rate-limited": "The code host asked Hail to slow down. Hail goes on by itself.",
  "re-read-failed": "The result of the merge could not be read. Hail looks again.",
  "read-transient": "The code host could not be read just now. Hail tries again.",
  resumed: "A pause ended, and the work goes on.",
  "queue-base-behind":
    "The merge queue built on a commit that the base branch does not have yet. The fixer waits for it.",
  "queue-base-conflict":
    "The newest base branch conflicts with the pull request. The branch is brought up to date first.",
  "queue-repair-limit":
    "The merge queue removed the pull request again, and the limit of repairs for that is reached.",
  "request-gone": "The request for changes that started the fixer no longer stands. Hail goes on.",
  "review-advisory": "The review only gives advice here. Hail goes on.",
  "review-advisory-unusable": "The review, which only gives advice here, did not succeed.",
  "review-changes": "The review of this commit asks for changes. A fix is due.",
  "review-check": "Hail compared the check it published with the reviews.",
  "review-pass": "The review of this commit passed.",
  "review-unusable-retry": "The review gave no usable answer. Hail tries again.",
  "risky-change-stale": "What is known of a risky change is for an older commit. Hail looks again.",
  "scan-again": "The security scan is due again.",
  scanned: "The security scan ended.",
  "scan-first": "The stored fix goes through the security scan first.",
  "scans-finished": "The security scans finished after all.",
  "secrets-clean-pending": "Hail waits for the search for secrets.",
  shadow: "Shadow mode is on, so Hail changed nothing.",
  "shadow-decided": "Shadow mode wrote down what Hail would have done.",
  "shadow-review-changes": "The review of the stored fix asks for more changes.",
  "shadow-to-gate": "The stored fix goes on to the merge conditions.",
  shadowed: "Shadow mode wrote the notice down and did not post it.",
  "size-limit-passed": "The change is over a size limit that only warns.",
  "stage-off": "This step is switched off for the repository.",
  "source-not-file": "The fixer named a source that is not a file of this commit.",
  stale: "The security result is for an older commit. Hail needs a new one.",
  superseded: "Newer work took its place.",
  "update-already-shadowed": "The update of this commit was already made in shadow mode.",
  "update-shadowed": "Hail would have updated the branch. In shadow mode it pushes nothing.",
  "vulns-within-policy-pending": "Hail waits for the search for known security problems.",
  "work-was-lost": "Hail found a pull request without any work and planned it again.",
  "worker-shutdown": "The worker was stopped. The work goes back into the queue.",
  "write-not-visible-yet":
    "Hail does not know whether something it sent to the code host, such as a comment, arrived. It looks again before it sends it once more.",
  "wrong-start-head": "A new commit arrived during the fix, so it was not used.",
};

/** What whoever changes the pull request can move. */
const AUTHOR: Readonly<Record<string, string>> = {
  "behind-base-human": "The branch is behind its base, and Hail may not update it.",
  "blocking-findings": "The review found problems that must be fixed.",
  "changes-requested": "A person asked for changes in a review.",
  "checks-failed": "A required check failed.",
  "checks-other-workflow":
    "The branch holds another version of a required check's workflow file than the branch Hail compares it with.",
  "checks-red": "A required check failed.",
  "checks-workflow-differs":
    "The branch holds another version of a required check's workflow file than the branch Hail compares it with.",
  "checks-workflow-outdated":
    "The base branch changed the workflow file of a required check. The branch needs an update.",
  closed: "The pull request is closed.",
  "commits-not-signed": "The code host wants signed commits, and some are not signed.",
  conflict: "The branch conflicts with its base branch.",
  draft: "The pull request is still a draft.",
  "fork-head": "The branch is in a fork, and Hail never pushes to a fork.",
  "branch-rule-refused": "The code host refused the push: a rule for the branch does not allow it.",
  "email-push-refused":
    "The code host refuses the e-mail address the commits are made with. The bot needs one it accepts.",
  "secret-push-refused":
    "The code host found something that looks like a secret in the new commit. A person must look at it.",
  "workflow-push-refused":
    "The new commit changes a workflow file, and Hail has no permission to push one.",
  "shared-branch":
    "Its branch is one that others work from, such as the default branch, and Hail never pushes to that.",
  "not-open": "The pull request is not open.",
  "pr-closed": "The pull request is closed.",
  "pr-gone": "The pull request does not exist any more.",
  "pr-not-open": "The pull request is not open.",
  "queue-ahead-not-passed":
    "Hail's check is no success any more for it or for a pull request ahead in the merge queue.",
  "queue-reviews-not-passed":
    "The reviews of it or of a pull request ahead in the merge queue do not pass any more.",
  "queue-changes-requested": "A person asked for changes while it was in the merge queue.",
  "queue-unmergeable": "The merge queue says that it cannot be merged.",
  "rule-branch-naming": "The name of the branch does not follow the rule of this repository.",
  "rule-changelog-fragment-required": "The pull request has no changelog entry.",
  "rule-commit-signoff": "A commit is not signed off.",
  "rule-conventional-title": "The title does not have the form of a Conventional Commit.",
  "rule-description-not-empty": "The pull request has no description.",
  "rule-forbidden-paths":
    "The pull request changes a file that this repository does not allow to change.",
  "rule-linked-issue": "The description links no issue.",
  "rule-lockfile-only-change": "A lockfile changed without its manifest.",
  "rule-no-new-skip-markers":
    "The pull request adds a marker that skips a test or leaves work open.",
  "rule-tests-changed-with-source": "The code changed and no test did.",
  "secrets-found": "The change may contain a secret, such as a password or a key.",
  "secrets-in-commit": "A commit may contain a secret, such as a password or a key.",
  "threads-unanswered": "Review threads were resolved without an answer.",
  "threads-to-fixer": "The fixer answers the open review threads first.",
  "threads-unresolved": "Review threads are still open.",
  "vulns-blocked": "The change brings in known security problems.",
  "vulns-over-policy": "The change brings in known security problems.",
  "update-conflict":
    "The base branch changed the same places. Somebody has to merge it into the branch and settle the conflict.",
};

/** What whoever approves, merges and commands can move. */
const MAINTAINER: Readonly<Record<string, string>> = {
  "build-runs-lost": "Three workers stopped during the build. A maintainer must answer.",
  "build-turns-spent": "Three build turns began without a saved result. A maintainer must answer.",
  "build-agent-blocked": "The builder found a blocker. A maintainer must answer.",
  "build-agent-too-large":
    "The builder's change is too large for one pull request. A maintainer must decide what to do.",
  "build-no-change":
    "The builder found no change to make. A person should look and close the issue if it is done.",
  "build-no-change-partial":
    "The builder found some work, but did not complete the issue. A maintainer must look.",
  "approvals-after-push": "It needs a new approval, because a commit came after the last one.",
  "approvals-missing": "It needs an approval of this commit.",
  "attempts-exhausted": "A step failed too many times, and Hail gave up.",
  "author-untrusted": "The author is not on the list of people Hail works for.",
  "base-changes-lost": "A merge of the base branch left out a change of the base.",
  "base-changes-uncompared":
    "A merge of the base branch could not be compared, and trying again would not change that.",
  "base-not-allowed": "Hail does not merge into the base branch of this pull request.",
  "base-stacked": "It builds on the branch of another pull request, which comes first.",
  "change-superseded":
    "The base branch seems to do the same already. Close this, ask for a new review if it is needed, or merge the base in.",
  "changes-without-findings": "The review asked for changes without naming any.",
  "check-declined": "The fixer says that a failed check cannot be fixed in this pull request.",
  "check-failed": "A command of the project failed on the merge that an AI agent made.",
  "check-fails-on-base":
    "A command of the project fails on the base branch too, so the merge that an AI agent made waits.",
  "check-fails-without-fix": "A command of the project fails with the fix and without it.",
  "known-failures-wait":
    "Tests fail without the fix too, and this repository wants a person to look at such a fix.",
  "fix-test-not-seen":
    "Tests fail without the fix too, and no report shows that the test of the fix passed.",
  "check-not-compared":
    "A command of the project failed on the fix, and Hail could not find out whether it fails without the fix too.",
  "checks-head-mismatch": "The checks and the wait are for different commits.",
  "checks-need-human": "A required check waits for a person.",
  "checks-not-run": "The project's own checks could not run on the change that an AI agent made.",
  "checks-rerun-exhausted": "A check failed again after every rerun.",
  "checks-rerun-unavailable": "A check failed, and Hail cannot start it again.",
  "checks-stuck": "A required check runs far too long and looks stuck.",
  "checks-timeout": "The required checks did not finish in time.",
  "checks-workflow-changed":
    "The pull request changes the workflow file of a required check, so a person has to look.",
  "claims-abandoned": "A step lost its worker again and again, and Hail gave up.",
  "claims-untestable": "The fixes cannot be proved by a test, so Hail stopped.",
  "commit-not-recorded": "The fix could not be stored, so Hail stopped.",
  "consent-off": "Hail was switched off for this pull request.",
  "decision-unanswered":
    "The read-only look before a fix got no answer it could read, so nothing was judged.",
  denied: "A command was not accepted.",
  "drift-require-human": "The branch is behind its base branch, and a person has to update it.",
  "eligibility-unverified": "The merge was asked for before the conditions were checked.",
  "external-limited": "The external review stopped at a limit.",
  "external-parked": "The external review waits at a limit.",
  "external-stalled": "The external review did not come to an end.",
  failed: "A step failed.",
  "failed-again": "The fix failed again after a second try.",
  "file-list-truncated": "The change is too large for the code host to list all its files.",
  "file-list-unreadable": "The list of changed files could not be read.",
  "findings-not-decreasing": "The number of findings does not go down from round to round.",
  "fix-answer-not-posted": "The answers of the fixer could not be posted.",
  "fix-too-large": "The fix is larger than a size limit leaves room for, so it was not pushed.",
  "fixer-no-change":
    "The fixer left a blocking finding unchanged. Change it where it belongs, or decide it and ask for another review.",
  "forge-not-found": "The code host did not find what was to be merged.",
  "forge-not-mergeable": "The code host says that it cannot be merged.",
  "forge-protection-refused": "The branch rules of the code host refused the merge.",
  freeze: "Merging is stopped for a freeze.",
  "granter-untrusted": "The person who opted it in may not do so.",
  "handler-error": "A step ended with an error inside Hail.",
  "head-unknown": "The merge was asked for without naming a commit.",
  "held-in-queue": "Somebody put the pull request on hold while it was in the merge queue.",
  "held-not-left": "It is on hold and may still be in the merge queue.",
  hold: "Somebody put the pull request on hold.",
  "hold-unreadable": "Whether it is on hold could not be read, so Hail does not merge.",
  "invalid-notice": "Hail could not write its notice about a stop.",
  "limit-external-max-rounds-per-head":
    "This commit had all external reviews that the limit allows.",
  "limit-external-max-rounds-per-pr": "It had all external reviews that the limit allows.",
  "limit-external-max-unanswered-per-head":
    "The external reviewers did not answer for this commit.",
  "limit-external-max-unanswered-per-pr":
    "The external reviewers left too many requests without an answer.",
  "limit-file-max-lines": "The pull request touches a file that is longer than the limit.",
  "limit-fix-max-changed-lines-per-round": "A fix by Hail was larger than the limit for one round.",
  "limit-fix-max-growth": "The fixes by Hail made the pull request grow beyond the limit.",
  "limit-fix-max-rounds-per-head": "Hail made as many fixes at this commit as the limit allows.",
  "limit-fix-max-rounds-per-pr": "Hail made as many fixes as the limit allows.",
  "limit-max-elapsed": "Hail worked on it for as long as the limit allows.",
  "limit-pr-max-changed-lines": "The pull request changes more lines than the limit allows.",
  "limit-pr-max-files": "The pull request changes more files than the limit allows.",
  "limit-review-max-rounds-per-head": "This commit had all reviews that the limit allows.",
  "limit-review-max-rounds-per-pr": "It had all reviews that the limit allows.",
  "limit-update-max-attempts-per-file":
    "Hail could not resolve a conflict within the tries the limit allows.",
  "limit-update-max-rounds-per-pr": "Hail resolved as many conflicts as the limit allows.",
  lockfile: "A conflict in a lockfile needs a person.",
  "loop-governor": "The loop stopped at a limit.",
  "lost-again": "Hail lost its work on this pull request twice and stopped.",
  "nothing-follows": "A step ended and nothing followed it, so Hail does not go on by itself.",
  manual: "All conditions hold. A person has to merge it.",
  "markers-left": "The AI agent left conflict markers in a file.",
  "merge-freeze": "Merging is stopped for a freeze.",
  "on-editor-not-trusted":
    "A comment switched Hail on, but somebody else changed it. Write a new comment.",
  "on-editor-unknown":
    "A comment switched Hail on, but Hail cannot tell who changed it last. Write a new comment.",
  "on-hidden": "A comment switched Hail on, but it is hidden. Write a new comment.",
  "on-not-allowed": "A comment switched Hail on, and it did not count.",
  "on-rate-limited":
    "A comment switched Hail on, but there were too many commands. Try again later.",
  "on-role-too-low": "A comment switched Hail on, but its author may not do that.",
  "on-role-unread":
    "A comment switched Hail on, but the role of its author could not be read. Write a new comment.",
  "merge-marked-ready": "It is ready. A person has to merge it.",
  "merge-outcome-unknown": "Hail asked for the merge and does not know whether it happened.",
  "merge-rejected": "The code host refused the merge.",
  "merge-unconfirmed": "Hail asked for the merge, and the code host has not confirmed it.",
  "merged-other-head": "It was merged at a commit that Hail did not check.",
  "no-consent": "The pull request is not opted in.",
  "no-result": "The AI agent ended without a usable answer.",
  "not-configured": "The configuration leaves conflicts to a person.",
  "not-opted-in": "The pull request is not opted in.",
  "foreign-commit":
    "A commit or a change of the branch is not one that the opt-in allows, so a person has to look.",
  "foreign-pull": "A pull request for this issue lacks Hail's marker, so Hail stops.",
  "not-text": "A file in conflict is not text, so a person has to choose.",
  "only-minor-findings": "Only small findings are left, and Hail stopped.",
  "opted-out": "Hail was switched off for this pull request.",
  oscillation: "The changes go back and forth, so Hail stopped.",
  "outcome-unknown": "Hail does not know whether the merge happened.",
  "outside-conflict": "The AI agent changed files that were not in conflict.",
  "policy-never": "The settings say that a person must update this branch.",
  "policy-require-human": "The settings ask for a person before this merge.",
  "pull-closed": "The pull request Hail opened for this issue is closed.",
  "timeline-too-large":
    "The issue has more label and title changes than Hail reads. A person has to decide about it.",
  "pull-number-differs":
    "The pull request Hail finds and the one it recorded have different numbers.",
  "update-refused": "The update of the branch was not pushed, because it broke a rule for pushes.",
  "push-refused": "The fix was not pushed, because it broke a rule for pushes.",
  "queue-check-pending": "Something stands in the way of the merge while it is in the merge queue.",
  "queue-entry-gone": "It left the merge queue without a merge.",
  "queue-entry-unreadable": "The entry in the merge queue could not be read.",
  "queue-entry-wrong-head": "The merge queue holds another commit.",
  "queue-evicted": "The merge queue took it out.",
  "queue-failed-at-head": "The merge queue already refused this commit once.",
  "queue-failure-open":
    "A check failed in the merge queue, and the fixer's round ended without a change.",
  "queue-not-left": "It should leave the merge queue, and that is not confirmed.",
  "queue-removal-unclear":
    "The merge queue removed the pull request, and Hail could not tell whether this change failed the check.",
  "queue-stuck": "It has been in the merge queue for too long.",
  refused: "Hail did not repeat a fix that had failed.",
  "recorded-pull-missing":
    "The code host no longer shows the pull request Hail recorded for this issue.",
  "result-missing": "Hail has no saved build result to push for this issue.",
  "repeated-finding": "The same finding came back after it was fixed.",
  "requeue-limit": "A step was put off too many times, and Hail gave up.",
  "retries-exhausted": "A step failed after every retry.",
  "retry-brake": "A step failed too often at this commit, and Hail stopped trying.",
  "reviewer-flip-flop": "The reviews contradict each other from round to round.",
  "role-too-low": "The account does not hold the role this command needs.",
  "role-unreadable": "Whether the account may give this command could not be read.",
  "risky-change-approver-unread":
    "Whether somebody who approved this risky change may approve it could not be read.",
  "risky-change-unapproved": "A risky change needs the approval of a person.",
  "build-unproven":
    "Something about this build is not proven, so a person has to approve this commit.",
  "build-proof-unread": "Hail could not read what the build still has to prove. It looks again.",
  "build-proof-approver-unread":
    "Hail could not read whether an account may approve what the build has not proven.",
  "rule-dependency-added-needs-approval":
    "A dependency changed. Somebody other than the author who may approve merges has to approve this commit.",
  "rule-visual-approval":
    "A person has to look at this change. Somebody other than the author who may approve merges approves this commit.",
  "visual-check-pending": "The check that makes what a person has to look at has not finished yet.",
  "visual-check-failed": "The check that makes what a person has to look at did not succeed.",
  "visual-check-empty": "The check that makes what a person has to look at was left out.",
  "rule-human-approvals":
    "This commit lacks approvals. Somebody other than the author who may approve merges has to give them.",
  "rule-required-labels": "A label that this repository asks for is missing.",
  "scan-incomplete": "The search for secrets could not read the whole fix.",
  "secret-scan-incomplete": "The search for secrets could not read the whole change.",
  "shadow-commit-gone": "The fix stored in shadow mode is gone.",
  "shadow-commit-too-large": "The fix is too large to be stored in shadow mode.",
  "size-limit": "The change is larger than the limit.",
  "size-unmeasurable": "The size of the change could not be measured.",
  "sources-disagree": "Two ways to measure the change gave different sizes.",
  stacked: "It is stacked with another pull request, so Hail does not update the branch.",
  "stop-unreadable": "Whether merging is stopped could not be read, so Hail does not merge.",
  "unchecked-on-this-forge":
    "Hail cannot read the merge rules of this code host, so nobody has checked them.",
  "uncovered-files": "The review did not cover every changed file.",
  "repaired-pass": "The review gave no readable answer, so it does not count as passed.",
  "conflict-protected": "A file that only a person may change is in conflict with the base branch.",
  undecided:
    "The AI agent could not settle the conflict. Somebody has to choose between the two sides.",
  "unknown-scope": "The review named something outside this change.",
  "unpushed-left": "A fix that was made has not been pushed.",
  unreadable: "A fact that Hail needs could not be read.",
  "untrusted-author": "The author is not on the list of people Hail works for.",
  "update-no-progress": "The branch should be updated, and Hail finds nothing it may update.",
  "wrong-head": "The review was about another commit.",
};

/** What only whoever runs Hail can move. */
const OPERATOR: Readonly<Record<string, string>> = {
  "agent-reads-outside":
    "The AI agent may be able to read files outside its checkout, so it was not started.",
  "agent-paused": "The AI agent for this step is paused.",
  "external-agent-waits":
    "The external review keeps waiting for a budget or a usage limit that opens again by itself.",
  auth: "The sign-in of an AI agent does not work any more.",
  budget: "A budget ran out.",
  "budget-agent_runs": "The budget for runs of AI agents ran out.",
  "budget-cost_usd": "The budget for the cost ran out.",
  "budget-exhausted": "A budget for this pull request ran out.",
  "budget-rounds": "The budget for rounds ran out.",
  "budget-tokens": "The budget for tokens ran out.",
  "budget-wall_clock": "The budget for time ran out.",
  "checkout-unreadable": "Hail could not read its own copy of the change.",
  "checkouts-left":
    "Copies of the change from earlier runs could not be removed from the machine where Hail runs.",
  "checks-missing": "A required check never reported for this commit.",
  "checks-not-configured": "Hail has no test command, so it cannot prove a fix.",
  "condition-not-composed": "The settings ask for a condition that this version cannot check.",
  "dry-run": "Merging is set to a dry run, so Hail does not merge.",
  "external-not-configured": "The external review is asked for, and none is set up.",
  "forge-forbidden": "Hail is not allowed to merge on the code host.",
  "gate-not-configured": "The conditions for a merge are not set up.",
  "host-rules-bypass": "Hail could get past a rule of the code host, so it does not merge.",
  "internal-error": "An error inside Hail stopped a step.",
  "kill-switch": "The operator has stopped all merging.",
  "merge-config-invalid": "The settings for merging are wrong.",
  "merge-dry-run": "Merging is set to a dry run. Nothing was merged.",
  "merge-method-not-allowed": "The code host does not allow the merge method that is set.",
  "merge-queue-required": "The code host wants a merge queue, and Hail is not set to use it.",
  "mode-unsupported": "The code host does not offer the merge mode that is set.",
  "no-checks-configured": "No required check is set, and the settings do not allow that.",
  "no-fixer": "No AI agent is set up to make fixes.",
  "no-handler": "This worker cannot do the step.",
  "no-merge-executor": "This version of Hail cannot merge here.",
  "no-review-role": "No AI agent is set up for the review.",
  "no-such-reviewer": "The external AI reviewer that was asked is not configured.",
  "no-usable-runner": "No AI agent can be used right now.",
  "not-owned": "Another Hail works for this repository.",
  outdated: "The program of an AI agent is too old.",
  "own-account-unknown": "Hail does not know its own account on the code host.",
  "policy-error": "A rule could not be checked.",
  "policy-invalid": "The settings for the opt-in are wrong.",
  "provider-auth": "The sign-in of an AI agent does not work.",
  "provider-outdated": "The program of an AI agent is too old.",
  "provider-usage-exhausted": "The quota of an AI agent is used up.",
  "push-permission-unknown":
    "Hail cannot tell whether a rule of the code host lets it push to the base branch.",
  "rate-limited-too-long":
    "A step was put off for too long, because a service allowed no more requests.",
  "rebase-loses-signatures": "The merge method that is set would lose the signatures.",
  "replan-build-failed": "Hail could not plan the next step.",
  "replan-not-built": "Hail could not plan the next step.",
  "repo-not-configured": "The repository is not in Hail's settings.",
  "repository-not-listed":
    "The repository is missing from the configuration file or switched off there, so its work waits.",
  "required-stage-off": "A review is required, and it is switched off.",
  "required-unbound": "A required check does not name the system that must report it.",
  "required-unread": "The rules of the code host for this branch could not be read.",
  "required-unreadable": "The list of required checks could not be read.",
  "required-workflow": "The code host requires a workflow that Hail cannot check.",
  "review-check-not-published": "The code host does not let Hail publish its check.",
  "review-not-configured": "The review is not set up.",
  "rule-error": "A rule failed to run.",
  "runners-paused": "The AI agent for this step is paused.",
  "runners-paused-too-long": "A step was put off for too long, because the AI agents are paused.",
  "scan-failed": "The security scan failed.",
  "secrets-clean-failed": "The search for secrets failed to run.",
  "step-not-started": "No worker has started the next step for a long time.",
  "strategy-not-allowed": "The repository does not allow the merge method that is set.",
  unhandled: "This version of Hail cannot do the step.",
  "unknown-rule": "The code host has a rule for this branch that Hail does not know.",
  "unreviewed-merge": "No review is required, and the settings do not allow that.",
  "usage-exhausted": "The quota of an AI agent is used up.",
  "vuln-check-unavailable": "The search for known security problems did not finish.",
  "vulns-within-policy-failed": "The search for known security problems failed to run.",
  "window-invalid": "The times for merging in the settings are wrong.",
  "workspace-tampered": "Something changed Hail's own files during a fix.",
  "writes-off": "Writing is switched off for this repository.",
};

/** The conditions of a merge. A condition that waits or cannot be read is stored as its name with an ending. */
export const CONDITIONS: readonly string[] = [
  ...[
    "already-requested",
    "approval-at-head",
    "base-branch",
    "budget",
    "checks-green",
    "consent",
    "external-review",
  ],
  ...["gate", "hold", "host-rules", "human-review", "kill-switch", "lost-base-changes"],
  ...["mergeable", "open"],
  ...[
    "build-proof",
    "pending-instruction",
    "pull-request",
    "queue",
    "review-policy",
    "risky-change-approved",
  ],
  ...["risky-changes-approved", "rule-branch-naming", "rule-changelog-fragment-required"],
  ...[
    "rule-commit-signoff",
    "rule-conventional-title",
    "rule-dependency-added-needs-approval",
    "rule-visual-approval",
  ],
  ...["rule-description-not-empty", "rule-forbidden-paths", "rule-human-approvals"],
  ...["rule-linked-issue", "rule-lockfile-only-change", "rule-no-new-skip-markers"],
  ...["rule-required-labels", "rule-tests-changed-with-source", "secrets-clean", "settled"],
  ...["strategy", "threads-resolved", "trusted-author", "vulns-within-policy", "window"],
];

/** The steps that can wait for a worker, without `run.`. */
const STEPS: readonly string[] = [
  ...["external-agent", "external-review", "fixer", "internal-review", "measure", "merge"],
  ...["resolve-conflict", "scan", "update-branch"],
];

const inWords = (part: string): string => part.replaceAll("-", " ");
const isWaiting = (code: string): string => `Hail waits for one fact: ${inWords(code)}.`;

const SENTENCES: ReadonlyMap<string, Explained> = new Map(
  [
    ...CONDITIONS.flatMap((name): [string, WhoActs, string][] => [
      ...["pending", "rate-limited", "stale", "transient"].map((end): [string, WhoActs, string] => [
        `${name}-${end}`,
        "nobody",
        isWaiting(name),
      ]),
      [`${name}-unreadable`, "maintainer", `Hail could not read one fact: ${inWords(name)}.`],
      [`${name}-failed`, "operator", `A check failed to run: ${inWords(name)}.`],
    ]),
    ...STEPS.map((step): [string, WhoActs, string] => [
      ...([`no-worker-for-${step}`, "operator"] as const),
      `No worker has started this step for hours: ${inWords(step)}.`,
    ]),
    ...Object.entries({
      ...{ nobody: NOBODY, author: AUTHOR, maintainer: MAINTAINER, operator: OPERATOR },
    }).flatMap(([who, codes]) =>
      Object.entries(codes).map(([code, sentence]): [string, WhoActs, string] => [
        ...([code, who as WhoActs] as const),
        sentence,
      ]),
    ),
  ].map(([code, who, sentence]) => [code, { who, sentence, known: true }]),
);

/** Every code that has a sentence of its own. A closed list, which {@link explainReason} extends by fixed endings only. */
export const STATUS_CODES: readonly string[] = [...SENTENCES.keys()].sort();

/**
 * Codes that say something about another code. A name in them counts only when
 * it is on the closed list, so that no other text is ever put in a sentence.
 */
type Family = readonly [
  RegExp,
  (inner: Explained) => Omit<Explained, "known">,
  /** The whole code for others, from the one inside it as they may see that. */
  (inner: string) => string,
];
const FAMILIES: readonly Family[] = [
  [/^(.+)-again$/u, (inner) => inner, (inner) => `${inner}-again`],
  [
    /^(.+)-expired$/u,
    ({ sentence }) => ({
      who: "maintainer",
      sentence: `Hail stopped waiting for this: ${sentence}`,
    }),
    (inner) => `${inner}-expired`,
  ],
  [
    /^no-progress-(.+)$/u,
    ({ sentence }) => ({ who: "maintainer", sentence }),
    (inner) => `no-progress-${inner}`,
  ],
  [
    /^(base-changes-lost|base-changes-uncompared)-[0-9a-f]{12}$/u,
    (inner) => inner,
    (inner) => inner,
  ],
];

/** The code of a budget that the operator named. The name is theirs, so it is in no sentence. */
const OWN_BUDGET = /^budget-/u;

/** The code itself when it looks like one, else null: other text in its place is never passed on. Pure. */
export function safeCode(code: string): string | null {
  return code.length <= 80 && /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/u.test(code) ? code : null;
}

/**
 * A stored reason code in words. Pure.
 *
 * Invariants: a code without a sentence is named, never hidden; and what does
 * not look like a code is not repeated, because it may be text of others.
 */
export function explainReason(code: string): Explained {
  const own = SENTENCES.get(code);
  if (own !== undefined) return own;
  const duplicatePart = /^duplicate-part-([1-9][0-9]{0,9})$/u.exec(code);
  if (duplicatePart?.[1] !== undefined) {
    return {
      who: "maintainer",
      sentence: `Hail found another issue for this part, issue ${duplicatePart[1]}. It kept the lower-numbered issue.`,
      known: true,
    };
  }
  const isCode = safeCode(code) !== null;
  for (const [shape, explain] of isCode ? FAMILIES : []) {
    const name = shape.exec(code)?.[1];
    const inner = name === undefined ? null : explainReason(name);
    if (inner?.known === true) return { ...explain(inner), known: true };
  }
  if (isCode && OWN_BUDGET.test(code)) {
    return { who: "operator", sentence: "A budget that the operator set ran out.", known: true };
  }
  const named = isCode ? `: ${code}` : "";
  return {
    who: "maintainer",
    sentence: `The reason is not known to this version of hail status${named}.`,
    known: false,
  };
}

/**
 * The code as it may leave the machine, or null when this version does not
 * know it. Pure. A name that the operator chose is not in it: each of their
 * budgets is `budget`.
 */
export function publicCode(code: string): string | null {
  if (!explainReason(code).known) return null;
  if (SENTENCES.has(code)) return code;
  for (const [shape, , build] of FAMILIES) {
    const name = shape.exec(code)?.[1];
    const inner = name === undefined ? null : publicCode(name);
    if (inner !== null) return build(inner);
  }
  return OWN_BUDGET.test(code) ? "budget" : safeCode(code);
}
