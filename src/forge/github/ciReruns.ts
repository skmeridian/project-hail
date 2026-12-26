import { HostError } from "../types.js";
import type { CiReruns } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { reqArray, reqInt } from "./json.js";
import type { WritePacer } from "./pacing.js";

const WHAT = "GitHub response";

/**
 * Re-running GitHub Actions: the write half, kept apart from the reads
 * (`ci.ts`) because it needs a credential of its own.
 *
 * Invariants:
 * - `api` must write with a token of the `ci-rerun` use. No other write of
 *   this adapter goes through it, and its token can do nothing else here.
 * - A run is named by its check suite id, as in `CheckRun.pipelineId`. The
 *   newest workflow run of the suite is started again.
 * - A re-run tests the commit the run was made for. It makes no new commit and
 *   puts nothing back into a merge queue.
 * - The answer says that GitHub took the request, not that anything passed.
 */
export function createCiReruns(api: GitHubApi, pacer: WritePacer): CiReruns {
  return {
    rerun: async (repo, runId, options) => {
      if (!/^\d+$/u.test(runId)) throw new HostError("validation", "not a check suite id");
      const runs = await api.paginate(
        {
          method: "GET",
          path: `${repoPath(repo)}/actions/runs`,
          repo,
          query: { check_suite_id: runId },
        },
        (page) => reqArray(page, "workflow_runs", WHAT),
      );
      const ids = runs.map((run) => reqInt(run, "id", WHAT));
      if (ids.length === 0) throw new HostError("not_found", "no workflow run in this check suite");
      const what = options?.failedOnly === true ? "rerun-failed-jobs" : "rerun";
      await pacer.run(undefined, () =>
        api.rest({
          method: "POST",
          path: `${repoPath(repo)}/actions/runs/${String(Math.max(...ids))}/${what}`,
          repo,
        }),
      );
    },
  };
}
