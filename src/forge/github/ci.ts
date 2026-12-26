import { fromFirstLine, tailBytes } from "../logTail.js";
import { HostError } from "../types.js";
import type { CiPipelines, PipelineRun, RepoRef } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import {
  optInt,
  optString,
  reqArray,
  reqInt,
  reqSha,
  reqString,
  withoutUndefined,
} from "./json.js";
import { checkStatus, conclusion } from "./map.js";

const WHAT = "GitHub response";
/** Failed jobs of one run whose logs are read. A matrix can fail in dozens of jobs for one reason. */
const MAX_JOBS = 5;
const FAILED = ["failure", "timed_out"];

/**
 * Reading GitHub Actions: runs, and the end of the logs of failed jobs.
 *
 * Invariants:
 * - Read-only: every call is a `GET` and so travels on the read transport.
 * - A run is named by its check suite id, which is what `CheckRun.pipelineId`
 *   holds, so a failing check leads to its log without another key.
 * - A log is never held whole: the transport keeps only its end, within
 *   `maxBytes` for all jobs together, and it never enters the response cache.
 * - The text is untrusted and not redacted. The caller does both.
 * - No log to read (a check of another App, an expired log, a missing
 *   permission) is an empty text or a `HostError`, never a made-up one.
 */
export function createCi(api: GitHubApi): CiPipelines {
  const runs = (
    repo: RepoRef,
    query: Record<string, string | undefined>,
    signal?: AbortSignal,
  ): Promise<unknown[]> =>
    api.paginate(
      {
        method: "GET",
        path: `${repoPath(repo)}/actions/runs`,
        repo,
        query,
        ...(signal === undefined ? {} : { signal }),
      },
      (page) => reqArray(page, "workflow_runs", WHAT),
    );
  return {
    list: async (repo, filter) => {
      const found = await runs(repo, { head_sha: filter.headSha, branch: filter.ref });
      return found
        .map((run): PipelineRun => {
          const status = checkStatus(reqString(run, "status", WHAT));
          return withoutUndefined<PipelineRun>({
            id: String(reqInt(run, "check_suite_id", WHAT)),
            key: optString(run, "path", WHAT) ?? optString(run, "name", WHAT) ?? "workflow",
            ref: optString(run, "head_branch", WHAT) ?? "",
            headSha: reqSha(run, "head_sha", WHAT),
            status,
            conclusion:
              status === "completed" ? conclusion(optString(run, "conclusion", WHAT)) : undefined,
            url: optString(run, "html_url", WHAT),
            runAttempt: optInt(run, "run_attempt", WHAT),
          });
        })
        .filter((run) => filter.key === undefined || run.key === filter.key);
    },

    failedLog: async (repo, runId, maxBytes, signal) => {
      if (!/^\d+$/u.test(runId)) throw new HostError("validation", "not a check suite id");
      const ids = (await runs(repo, { check_suite_id: runId }, signal)).map((run) =>
        reqInt(run, "id", WHAT),
      );
      if (ids.length === 0) return "";
      const jobs = await api.paginate(
        {
          method: "GET",
          path: `${repoPath(repo)}/actions/runs/${String(Math.max(...ids))}/jobs`,
          repo,
          query: { filter: "latest" },
          ...(signal === undefined ? {} : { signal }),
        },
        (page) => reqArray(page, "jobs", WHAT),
      );
      const failed = jobs.filter((job) =>
        FAILED.includes(optString(job, "conclusion", WHAT) ?? ""),
      );
      const read = failed.slice(0, MAX_JOBS);
      if (read.length === 0) return "";
      const share = Math.floor(maxBytes / read.length);
      const parts: string[] = [];
      for (const job of read) {
        const id = String(reqInt(job, "id", WHAT));
        const header = `=== job ${reqString(job, "name", WHAT)} (${id}) ===\n`;
        const room = Math.max(0, share - Buffer.byteLength(header) - 1);
        // GitHub answers with a redirect to a short-lived link on another origin. `fetch` follows
        // it and, by its own rules, does not send the credential there.
        const answer = await api.rest({
          method: "GET",
          path: `${repoPath(repo)}/actions/jobs/${id}/logs`,
          repo,
          tailBytes: room,
          ...(signal === undefined ? {} : { signal }),
        });
        const text = answer.truncated === true ? fromFirstLine(answer.text) : answer.text;
        parts.push(header + tailBytes(text, room));
      }
      if (failed.length > read.length) {
        parts.push(`[${String(failed.length - read.length)} more failed jobs are not shown]`);
      }
      return tailBytes(parts.join("\n"), maxBytes);
    },
  };
}
