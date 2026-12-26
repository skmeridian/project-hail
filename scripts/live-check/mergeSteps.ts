/** The steps that move commits: branch update, merge and deletion of a branch. */
import type { MergeOptions } from "../../src/forge/types.js";
import { branchesOf, draftStep, need, yes } from "./steps.js";
import type { RunContext, Step } from "./steps.js";

const MESSAGE = { commitTitle: "test: merge an invented change", commitBody: "An invented text." };

/** How often a read is repeated while the code host still works on a change. */
const LOOKS = 10;

/** Reads until `done` or for {@link LOOKS} times, and returns the last answer whichever it was. */
async function settle<T>(
  { pause }: RunContext,
  read: () => Promise<T>,
  done: (value: T) => boolean,
): Promise<T> {
  let value = await read();
  for (let look = 1; look < LOOKS && !done(value); look += 1) {
    await pause();
    value = await read();
  }
  return value;
}

const updateStep = (what: string, expected: string, right: boolean): Step => ({
  ...{ op: "branchSync.updateFromBase", what, expected },
  run: async (context) => {
    const { host, baseSha } = context;
    const [pr, before] = [need(context.pr), need(context.headSha)];
    await need(host.branchSync).updateFromBase(pr, right ? before : need(baseSha));
    // Accepted is not done: the new commit arrives later.
    const now = await settle(
      context,
      () => host.prs.get(pr),
      ({ headSha }) => headSha !== before,
    );
    context.headSha = now.headSha;
    return yes(now.headSha !== before, "a new head");
  },
});

const mergeStep = (what: string, expected: string, right: boolean): Step => ({
  ...{ op: "prs.merge", what, expected },
  run: async (context) => {
    const { host, repo, run } = context;
    const [pr, head] = [need(context.pr), need(context.headSha)];
    const expectedHead = right ? head : need(context.baseSha);
    // Without this a refusal could only mean that GitHub was still computing.
    await settle(
      context,
      () => host.prs.mergeability(pr),
      ({ conflicts }) => conflicts !== "unknown",
    );
    const options: MergeOptions = { method: "merge", expectedHead, ...MESSAGE };
    const { mergeCommit } = await host.prs.merge(pr, options);
    const tip = await host.repo.branchHead(repo, branchesOf(run).base);
    return [
      yes((await host.prs.get(pr)).state === "merged", "merged"),
      yes(mergeCommit !== undefined && tip === mergeCommit, "base at the merge commit"),
    ].join(", ");
  },
});

const deleteStep = (
  what: string,
  expected: string,
  commit: (context: RunContext) => string | undefined,
): Step => ({
  ...{ op: "repo.deleteBranch", what, expected },
  run: async (context) => {
    const { host, repo, run } = context;
    const { head } = branchesOf(run);
    await host.repo.deleteBranch(repo, head, need(commit(context)));
    return yes((await host.repo.branchHead(repo, head)) === null, "gone");
  },
});

const commitStep = (what: string, branch: "base" | "head", keep: "baseSha" | "movedSha"): Step => ({
  ...{ op: "set-up", what, expected: "ok" },
  run: async (context) => {
    const name = branchesOf(context.run)[branch];
    // The branch exists only when the run got as far as a pull request.
    need(context.pr);
    const made = await context.bench.addCommit(name);
    context[keep] = made;
    return yes((await context.host.repo.branchHead(context.repo, name)) === made, "found");
  },
});

/** They follow the first steps and use their pull request. */
export const MERGE_STEPS: readonly Step[] = [
  commitStep("a new commit on the base", "base", "baseSha"),
  updateStep("take in the base, naming another head", "head_moved", false),
  updateStep("take in the base", "ok", true),
  draftStep(false),
  mergeStep("merge, naming another head", "head_moved", false),
  mergeStep("merge", "ok", true),
  commitStep("a late commit on the merged branch", "head", "movedSha"),
  deleteStep("delete the branch at the merged commit, though it moved", "head_moved", (context) =>
    context.movedSha === undefined ? undefined : context.headSha,
  ),
  deleteStep("delete the branch", "ok", ({ movedSha }) => movedSha),
  deleteStep("delete it again", "ok", ({ movedSha }) => movedSha),
];
