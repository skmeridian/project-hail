/**
 * The steps on the merge queue. They use the one branch a person prepares,
 * whose queue waits for a check that the tool reports for the pull request and
 * nobody ever reports for the queue's own commit. So an entry stays in it.
 */
import { NO_FAKE, said } from "./pushSteps.js";
import { RULES_BRANCH } from "./safety.js";
import { NotTriedError, TITLE, branchesOf, need, settle, yes } from "./steps.js";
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
      const head = await bench.makeBranch(branchOf(run), before);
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
];
