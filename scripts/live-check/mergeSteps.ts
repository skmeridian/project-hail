/** The steps that move commits: branch update, merge and deletion of a branch. */
import { isHostError } from "../../src/forge/types.js";
import type { MergeOptions } from "../../src/forge/types.js";
import type { ReadsAfter } from "./answerLoser.js";
import { TITLE, branchesOf, draftStep, need, yes } from "./steps.js";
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
    if (now.headSha !== before) context.hostCommits.set("update", now.headSha);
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
    if (mergeCommit !== undefined) context.hostCommits.set("merge", mergeCommit);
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

/** A second pull request, whose two branches change one file differently. */
const CONFLICT_STEPS: readonly Step[] = [
  {
    ...{ op: "set-up", what: "a pull request that conflicts", expected: "ok" },
    run: async (context) => {
      const { bench, host, repo, run } = context;
      const branches = branchesOf(`${run}/conflict`);
      await bench.makeBranch(branches.base, null);
      await bench.makeBranch(branches.head, null);
      const input = { title: TITLE, body: "A text.", ...branches, draft: false };
      const pr = (await host.prs.create(repo, input)).ref;
      context.conflict = { pr, head: await bench.makeConflict(pr, branches) };
      const { conflicts } = await settle(
        context,
        () => host.prs.mergeability(pr),
        (state) => state.conflicts === "conflicting",
      );
      return yes(conflicts === "conflicting", "seen as conflicting");
    },
  },
  {
    ...{ op: "branchSync.updateFromBase", what: "take in a base that conflicts" },
    expected: "conflict",
    run: async ({ host, conflict }) => {
      const { pr, head } = need(conflict);
      await need(host.branchSync).updateFromBase(pr, head);
      return "accepted";
    },
  },
  {
    ...{ op: "prs.merge", what: "merge a pull request that conflicts", expected: "conflict" },
    run: async ({ host, conflict }) => {
      const { pr, head } = need(conflict);
      await host.prs.merge(pr, { method: "merge", expectedHead: head, ...MESSAGE });
      return "merged";
    },
  },
];

/**
 * A merge that was carried out while its answer got lost. It may end as merged
 * or as unknown. Any other end would let Hail go on as if it were not merged.
 */
const lostStep = (what: string, reads: ReadsAfter): Step => ({
  ...{ op: "prs.merge", what, expected: "ok" },
  run: async (context) => {
    const { bench, host, repo, run } = context;
    const branches = branchesOf(`${run}/lost-${reads}`);
    const base = await bench.makeBranch(branches.base, null);
    const expectedHead = await bench.makeBranch(branches.head, base);
    const input = { title: TITLE, body: "A text.", ...branches, draft: false };
    const pr = (await host.prs.create(repo, input)).ref;
    await settle(
      context,
      () => host.prs.mergeability(pr),
      ({ conflicts }) => conflicts !== "unknown",
    );
    let end: string;
    let sent: number;
    bench.answers.start(reads);
    try {
      await host.prs.merge(pr, { method: "merge", expectedHead, ...MESSAGE });
      end = "said merged";
    } catch (error) {
      if (!isHostError(error, "transient")) throw error;
      end = "said unknown";
    } finally {
      sent = bench.answers.end();
    }
    const { state } = await host.prs.get(pr);
    return [end, yes(state === "merged", "merged"), yes(sent === 1, "sent once")].join(", ");
  },
});

/** The account GitHub itself writes commits as (`web-flow`). */
const GITHUB_ID = "19864447";

/**
 * Says in fixed words who the code host names as the author of the commits it
 * wrote itself. Whether a cleanup may know an older run's branches by their
 * last commit depends on it.
 */
export async function describeAuthors(context: RunContext): Promise<string[]> {
  const lines: string[] = [];
  for (const [what, commit] of context.hostCommits) {
    let who = "could not be read";
    try {
      const id = await context.bench.authorOf(commit);
      if (id === null) who = "no account";
      else if (id === context.selfId) who = "the App's own account";
      else who = id === GITHUB_ID ? "GitHub's own account" : "another account";
    } catch {
      // Only a note: the steps and the cleanup do not depend on it.
    }
    lines.push(`Author of the ${what} commit: ${who}`);
  }
  return lines;
}

/** They follow the first steps; all but the last five use their pull request. */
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
  ...CONFLICT_STEPS,
  lostStep("merge, and lose the answer", "work"),
  lostStep("merge, and lose the answer and the reads after it", "fail"),
];
