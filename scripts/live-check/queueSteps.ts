/**
 * The steps on the merge queue. They use the one branch a person prepares.
 * That branch has to require the check `live-check` before anything is queued.
 * The last steps put the pull request through the queue: the tool reports the
 * check for the commit the queue built, then waits for the merge.
 */
import type { RequiredChecks } from "../../src/forge/types.js";
import { isFullCommitId } from "../../src/util/commitId.js";
import { kindOf } from "./cleanup.js";
import { NO_FAKE, said } from "./pushSteps.js";
import { QUEUE_FILE, RULES_BRANCH, RULES_CHECK } from "./safety.js";
import { NotTriedError, QUEUE_MERGE_LOOKS, TITLE, branchesOf, need, settle, yes } from "./steps.js";
import type { RunContext, Step } from "./steps.js";

const branchOf = (run: string): string => branchesOf(`${run}/queue`).head;

/** What a read says about the entry, once there is one or none as wanted. */
async function entryOf(context: RunContext, wanted: boolean): Promise<string> {
  const queue = need(context.host.mergeQueue);
  const { pr } = need(context.queued);
  const entry = await settle(
    context,
    () => queue.entry(pr),
    (found) => (found !== null) === wanted,
  );
  if (!wanted) return yes(entry === null, "out of the queue");
  const byHail = entry?.enqueuedBy?.id === context.selfId;
  return `${yes(entry !== null, "in the queue")}, ${yes(byHail, "by Hail's account")}`;
}

const enqueueStep = (what: string, expected: string, right: boolean): Step => ({
  ...{ op: "mergeQueue.enqueue", what, expected },
  run: async (context) => {
    const { pr, head, before } = need(context.queued);
    await need(context.host.mergeQueue).enqueue(pr, right ? head : before);
    return entryOf(context, true);
  },
});

const dequeueStep = (what: string, note: boolean): Step => ({
  ...{ op: "mergeQueue.dequeue", what, expected: "ok" },
  run: async (context) => {
    const { pr } = need(context.queued);
    const queue = need(context.host.mergeQueue);
    await queue.dequeue(pr);
    const seen = await entryOf(context, false);
    // Only a note, as the fake keeps no reason. It is a word of the adapter's own list.
    const removal = note ? await queue.lastRemoval?.(pr) : null;
    if (note) context.notes.push(`Reason read for the removal: ${removal?.reason ?? "none"}`);
    return seen;
  },
});

export const QUEUE_STEPS: readonly Step[] = [
  {
    ...{ op: "set-up", what: `a pull request on ${RULES_BRANCH}`, expected: "ok" },
    run: async (context) => {
      const { bench, host, repo, run } = context;
      const before = await host.repo.branchHead(repo, RULES_BRANCH);
      if (before === null || !(await need(host.mergeQueue).enabledFor(repo, RULES_BRANCH))) {
        context.notes.push(`The queue was not tried: no ${RULES_BRANCH} branch with a merge queue`);
        throw new NotTriedError("a person has to prepare the branch");
      }
      const checks = host.checks;
      if (checks === undefined || checks.requiredFor === undefined) {
        context.notes.push(
          `The queue was not tried: the required checks of ${RULES_BRANCH} could not be read`,
        );
        throw new NotTriedError("the required check could not be read");
      }
      let required: RequiredChecks;
      try {
        required = await checks.requiredFor(repo, RULES_BRANCH);
      } catch (error) {
        context.notes.push(
          `The queue was not tried: the required checks of ${RULES_BRANCH} could not be read (${kindOf(error)})`,
        );
        throw new NotTriedError("the required check could not be read");
      }
      // An incomplete list is not a list that demands the check.
      if (required.unread !== null) {
        context.notes.push(
          `The queue was not tried: the required checks of ${RULES_BRANCH} could not be read`,
        );
        throw new NotTriedError("the required check could not be read");
      }
      const demanded = required.checks.some(
        (check) => check.name === RULES_CHECK && check.pattern !== true,
      );
      if (!demanded) {
        context.notes.push(
          `The queue was not tried: ${RULES_BRANCH} does not require the check ${RULES_CHECK}`,
        );
        throw new NotTriedError("the required check is not demanded");
      }
      const head = await bench.prepareFile(branchOf(run), before, QUEUE_FILE, `A line of ${run}.`);
      const input = { title: TITLE, body: "A text.", head: branchOf(run), base: RULES_BRANCH };
      const pr = (await host.prs.create(repo, { ...input, draft: false })).ref;
      await bench.passCheck(head);
      context.queued = { pr, head, before };
      const { conflicts } = await settle(
        context,
        () => host.prs.mergeability(pr),
        (state) => state.conflicts !== "unknown",
      );
      return yes(conflicts !== "conflicting", "without a conflict");
    },
  },
  enqueueStep("put it in the queue, naming another head", "head_moved", false),
  enqueueStep("put it in the queue", "ok", true),
  enqueueStep("put it in again", "ok", true),
  {
    ...{ op: "identity.pushCredentials", what: "push to it while it is in the queue" },
    ...{ expected: "ok", noFake: NO_FAKE },
    run: async (context) => {
      const { host, repo, run } = context;
      const { head, pr } = need(context.queued);
      const git = need(context.git);
      // Without an entry the push would say nothing about the queue.
      need(await need(host.mergeQueue).entry(pr));
      const change = { file: `${run}-queued.txt`, text: "An invented line.\n" };
      const outcome = await git.push({ branch: branchOf(run), head, ...change });
      return [
        said(outcome),
        yes(
          outcome.kind === "remote-refused" && outcome.because === "merge-queue",
          "known as the queue's refusal",
        ),
        yes((await host.repo.branchHead(repo, branchOf(run))) === head, "branch as before"),
        await entryOf(context, true),
      ].join(", ");
    },
  },
  dequeueStep("take it out", true),
  dequeueStep("take it out again", false),
  enqueueStep("put it in once more", "ok", true),
  {
    ...{ op: "set-up", what: "the commit the queue built", expected: "ok" },
    run: async (context) => {
      const sha = await queueCommitOf(context);
      if (sha !== null) context.queueSha = sha;
      return yes(sha !== null, "one queue commit for this pull request");
    },
  },
  {
    ...{ op: "set-up", what: "in the queue, and not merged yet", expected: "ok" },
    run: async (context) => {
      const { pr } = need(context.queued);
      const entry = await need(context.host.mergeQueue).entry(pr);
      const { state } = await context.host.prs.get(pr);
      return [yes(entry !== null, "in the queue"), yes(state !== "merged", "not merged")].join(
        ", ",
      );
    },
  },
  {
    ...{ op: "set-up", what: "report the check for the queue commit", expected: "ok" },
    run: async (context) => {
      const sha = need(context.queueSha);
      await context.bench.passCheck(sha);
      const runs = await need(context.host.checks).atCommit(context.repo, sha);
      const passed = runs.some(
        (run) =>
          run.name === RULES_CHECK &&
          run.status === "completed" &&
          run.conclusion === "success" &&
          run.headSha === sha,
      );
      return yes(passed, "passed for the queue's commit");
    },
  },
  {
    ...{ op: "set-up", what: "merged by the queue", expected: "ok" },
    run: async (context) => {
      const { pr } = need(context.queued);
      const { host, repo } = context;
      const queue = need(host.mergeQueue);
      const seen = await settle(
        context,
        async () => ({
          pull: await host.prs.get(pr),
          entry: await queue.entry(pr),
          tip: await host.repo.branchHead(repo, RULES_BRANCH),
          removal: (await queue.lastRemoval?.(pr)) ?? null,
        }),
        (row) => row.pull.state === "merged" && row.entry === null,
        QUEUE_MERGE_LOOKS,
      );
      const reason = seen.removal?.reason ?? "none";
      context.notes.push(`The queue's last removal says: ${reason}`);
      return [
        yes(seen.pull.state === "merged", "merged"),
        yes(
          seen.pull.mergeCommit !== undefined && seen.tip === seen.pull.mergeCommit,
          "on the rules branch",
        ),
        yes(seen.entry === null, "out of the queue"),
        yes(seen.removal?.reason !== "manual", "not taken out by hand"),
      ].join(", ");
    },
  },
  {
    ...{ op: "set-up", what: "what Hail reads about the merged pull request", expected: "ok" },
    run: async (context) => {
      const { pr } = need(context.queued);
      const pull = await context.host.prs.get(pr);
      const tip = await context.host.repo.branchHead(context.repo, RULES_BRANCH);
      // The read has no field for who merged. The word is yes only if one appears.
      const who = "mergedBy" in pull ? "yes" : "no";
      return [
        yes(pull.state === "merged", "state merged"),
        yes(
          pull.mergeCommit !== undefined && pull.mergeCommit === tip,
          "merge commit is the rules branch",
        ),
        `who merged is in the read: ${who}`,
      ].join(", ");
    },
  },
];

/** The queue's commit for this pull request and this base, or null when it is not exactly one. */
async function queueCommitOf(context: RunContext): Promise<string | null> {
  const { pr } = need(context.queued);
  const prefix = `gh-readonly-queue/${RULES_BRANCH}/pr-${String(pr.number)}-`;
  const found = (await context.bench.branches()).filter((branch) => {
    if (!branch.name.startsWith(prefix)) return false;
    return isFullCommitId(branch.name.slice(prefix.length));
  });
  const [only] = found;
  if (found.length !== 1 || only === undefined || !isFullCommitId(only.tip)) return null;
  return only.tip;
}
