import type { Logger } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import { judgeLoneRuns } from "../../pipeline/handlers/loneRun.js";
import type {
  FailedTest,
  LoneRun,
  LoneRunGap,
  LoneRunPort,
  LoneRunRequest,
} from "../../pipeline/handlers/loneRun.js";
import type { HostGit, Workspace, WorkspaceLease } from "../../workspace/types.js";
import type { RunOutcome, TestRuns, TestTarget } from "./claimTests.js";
import { isRepoPath } from "./repoPath.js";

/**
 * What running tests alone needs. There is no way in here to push, to ask for
 * a push credential or to store a commit, and none may be added: the merged
 * commit is no one's work.
 */
export interface LoneRunOptions {
  acquire(request: Omit<LoneRunRequest, "tests">): Promise<WorkspaceLease>;
  hostGitFor(repo: RepoRef): Pick<HostGit, "mergeBase">;
  readonly forges: Pick<ForgeRegistry, "get">;
  /** See `createTestRuns`. */
  readonly runsOf: (target: TestTarget) => TestRuns | null;
  readonly log: Pick<Logger, "event">;
}

/** Stands for a file that did not load: no test has this name, so only the file's own entry counts. */
const NO_TEST = "no test of this file has this name";

/** What a run at the merged commit or at the base says about the test. Null: nothing. */
function failedIn(outcome: RunOutcome, test: FailedTest): boolean | null {
  switch (outcome.kind) {
    case "failed":
      return true;
    case "passed":
      return false;
    case "not-found":
      if (outcome.fileFailed) return true;
      return test.name === undefined ? false : null;
    default:
      return null;
  }
}

/**
 * Builds the {@link LoneRunPort} over the workspace module.
 *
 * Invariants:
 * - The checkout is in the ledger before it exists, owned by the job, and is
 *   released whatever happens, with the merged commit in it.
 * - `failed` needs three runs: the test fails twice at the head merged with
 *   the base, and on that same base it passes or does not exist yet.
 * - A test that fails once and passes once with the same files is unreliable.
 *   It gets `unknown` and is not run on the base: one pass there would
 *   blame the pull request for it.
 * - A pull request that changes what decides how tests run gets `unknown`,
 *   also for a pass: the runs use the base branch's version of it, and the
 *   queue used the pull request's.
 */
export function createLoneRuns(options: LoneRunOptions): LoneRunPort {
  const runOne = async (
    test: FailedTest,
    at: Pick<TestTarget, "workspace" | "base" | "jobId" | "signal" | "onActivity">,
    merged: string,
  ): Promise<LoneRun> => {
    const unknown = (gap: LoneRunGap): LoneRun => ({ kind: "unknown", gap });
    if (!isRepoPath(test.file)) return unknown("not-found");
    const runs = options.runsOf({ ...at, test: test.file, testName: test.name ?? NO_TEST });
    if (runs === null) return unknown("no-command");
    for (const look of ["first", "again"] as const) {
      const here = await runs.at(merged);
      if (here === null) return unknown("not-found");
      if (here.harnessChanged) return unknown("harness-changed");
      const failed = failedIn(here.outcome, test);
      if (failed === null) {
        return unknown(here.outcome.kind === "not-found" ? "not-found" : "not-finished");
      }
      if (!failed) return look === "first" ? { kind: "passed" } : unknown("unreliable");
    }
    const base = await runs.at(at.base);
    // Without the file, or without the test in it, the pull request brought the test.
    if (base === null || (base.outcome.kind === "not-found" && !base.outcome.fileFailed)) {
      return { kind: "failed" };
    }
    const before = failedIn(base.outcome, test);
    if (before === null) return unknown("not-finished");
    return { kind: before ? "fails-on-base" : "failed" };
  };

  /** The head merged with the tip of its base: a commit that exists in this checkout only. */
  const merge = async (
    workspace: Workspace,
    { pull, signal }: LoneRunRequest,
  ): Promise<{ readonly base: string; readonly commit: string | null }> => {
    const { repo } = pull.ref;
    const credentials = await options.forges.get(repo.forgeId).identity.gitCredentials(repo);
    const auth = { url: workspace.remoteUrl, ...(credentials === null ? {} : { credentials }) };
    const merged = await options
      .hostGitFor(repo)
      .mergeBase(workspace, pull.baseBranch, auth, { signal });
    const commit =
      merged.kind === "merged"
        ? merged.head
        : merged.kind === "up-to-date"
          ? workspace.headSha
          : null;
    return { base: merged.theirs, commit };
  };

  return {
    run: async (request) => {
      const { tests, jobId, signal, onActivity, headSha: head } = request;
      const lease = await options.acquire(request);
      try {
        const { workspace } = lease;
        const { base, commit } = await merge(workspace, request);
        if (commit === null) {
          options.log.event("queue.lone-run", { head, base, result: "unknown", gap: "conflict" });
          return { baseSha: base, result: { kind: "unknown", gap: "conflict" } };
        }
        const at = {
          ...{ workspace, base, jobId, signal },
          ...(onActivity === undefined ? {} : { onActivity }),
        };
        const runs: { test: FailedTest; run: LoneRun }[] = [];
        for (const test of tests) {
          const run = await runOne(test, at, commit);
          runs.push({ test, run });
          // One failure of its own is enough, and every further run costs minutes.
          if (run.kind === "failed") break;
        }
        const judged = judgeLoneRuns(runs);
        const { result } = judged;
        const gap = result.kind === "unknown" ? { gap: result.gap } : {};
        options.log.event("queue.lone-run", { head, base, result: result.kind, ...gap });
        return { baseSha: base, ...judged };
      } finally {
        await lease.release();
      }
    },
  };
}
