/** The steps that push through git: one commit, a workflow file, and the default branch. */
import { sharedBranch } from "../../src/pipeline/merge/ownBranch.js";
import type { PushOutcome } from "../../src/workspace/types.js";
import type { PushTry } from "./gitSide.js";
import { branchesOf, need, yes } from "./steps.js";
import type { RunContext, Step } from "./steps.js";

export const NO_FAKE = "no fake: our tests push with real git";
const TEXT = "An invented line.\n";
/** It could only be started by hand, from the default branch, where it never is. */
const WORKFLOW = `on: workflow_dispatch
jobs:
  nothing:
    runs-on: ubuntu-latest
    steps:
      - run: "true"
`;

/** What came of a push, in words of closed lists only. */
export function said(outcome: PushOutcome): string {
  if (outcome.kind === "remote-refused") return `${outcome.kind} (${outcome.because})`;
  if (outcome.kind !== "refused") return outcome.kind;
  return `${outcome.kind} (${outcome.violations.map(({ rule }) => rule).join(", ")})`;
}

const pushStep = (what: string, run: (context: RunContext) => Promise<string>): Step => ({
  ...{ op: "identity.pushCredentials", what, expected: "ok", noFake: NO_FAKE, run },
});

/** Pushes to the branch of the last push that worked, and says whether it stayed or moved. */
async function pushOn(context: RunContext, change: Pick<PushTry, "file" | "text">) {
  const { host, repo, run, pushedSha } = context;
  const branch = branchesOf(`${run}/push`).head;
  const before = need(pushedSha);
  const outcome = await need(context.git).push({ branch, head: before, ...change });
  return { outcome, before, now: await host.repo.branchHead(repo, branch) };
}

export const PUSH_STEPS: readonly Step[] = [
  pushStep("push one commit", async (context) => {
    const { bench, git, run, selfId } = context;
    need(git);
    context.pushedSha = await bench.makeBranch(branchesOf(`${run}/push`).head, null);
    const { outcome, now } = await pushOn(context, { file: `${run}-pushed.txt`, text: TEXT });
    const head = outcome.kind === "pushed" ? outcome.head : null;
    if (head !== null) context.pushedSha = head;
    return [
      said(outcome),
      yes(head !== null && now === head, "found at the new commit"),
      yes(head !== null && (await bench.authorOf(head)) === selfId, "by Hail's account"),
    ].join(", ");
  }),
  pushStep("push a workflow file, which the App may not", async (context) => {
    const file = ".github/workflows/live-check.yml";
    const { outcome, before, now } = await pushOn(context, { file, text: WORKFLOW });
    return [
      said(outcome),
      yes(
        outcome.kind === "remote-refused" && outcome.because === "workflow-files",
        "known as a workflow refusal",
      ),
      yes(now === before, "branch as before"),
    ].join(", ");
  }),
  // Both of Hail's own refusals. The tool's git gate is a third one, and is not to be reached.
  pushStep("push to the default branch, which Hail refuses", async (context) => {
    const { host, repo, run } = context;
    const git = need(context.git);
    const branch = await host.repo.defaultBranch(repo);
    const pull = { headBranch: branch, baseBranch: branchesOf(run).base };
    const named = { baseBranches: [], protectedBranches: [] };
    const why = sharedBranch(pull, (await host.repo.defaultBranch(repo)) === branch, named);
    const head = need(await host.repo.branchHead(repo, branch));
    const outcome = await git.push({ branch, head, file: `${run}-pushed.txt`, text: TEXT });
    const answer = said(outcome);
    return [
      answer,
      yes(why === "is-default-branch", "known as the default branch"),
      yes(answer === "refused (default-branch)", "refused for that alone"),
      yes((await host.repo.branchHead(repo, branch)) === head, "branch as before"),
    ].join(", ");
  }),
];
