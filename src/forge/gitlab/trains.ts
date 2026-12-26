import { tailBytes } from "../logTail.js";
import { HostError, isHostError } from "../types.js";
import type { CiPipelines, CiReruns, MergeQueue, MergeQueueEntry } from "../types.js";
import type { PipelineRun, PrRef, RepoRef } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import type { GitLabApi } from "./api.js";
import { actorOf, checkStateOf } from "./map.js";
import { mergeRequestPath } from "./reads.js";
import { asObject, int, optBool, optInt, optStr, str } from "./wire.js";
import { remap } from "./writes.js";
import { ownValue } from "../../util/ownValue.js";

/** Train statuses that mean the merge request is still on the train. */
const ON_TRAIN: Readonly<Record<string, MergeQueueEntry["state"]>> = {
  idle: "queued",
  stale: "queued",
  fresh: "awaiting_checks",
  merging: "locked",
};

/**
 * Merge trains as the merge queue (a paid-tier GitLab feature).
 *
 * - `enabledFor` is false unless the project says `merge_trains_enabled: true`.
 * - `entry` is null when the merge request is not on a train, or its car has
 *   finished (`merged`, `skip_merged`). A status this adapter does not know is
 *   `unknown`, never "queued".
 * - `enqueue` sends the expected head as `sha`.
 * - `dequeue` uses "cancel auto-merge", the documented way to leave a train;
 *   "not set to auto-merge" (409) means there is nothing to leave.
 */
export function gitlabMergeTrains(api: GitLabApi): MergeQueue {
  const car = (pr: PrRef): string => {
    mergeRequestPath(api, pr);
    return api.project(pr.repo, `/merge_trains/merge_requests/${String(pr.number)}`);
  };
  return {
    enabledFor: async (repo) =>
      optBool(
        asObject(await api.json({ path: api.project(repo), repo }), "project"),
        "merge_trains_enabled",
      ) === true,
    entry: async (pr) => {
      let answer: unknown;
      try {
        answer = await api.json({ path: car(pr), repo: pr.repo });
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
      const train = asObject(answer, "merge train car");
      const status = str(train, "status", "merge train car");
      if (status === "merged" || status === "skip_merged") return null;
      const mr = asObject(
        await api.json({ path: mergeRequestPath(api, pr), repo: pr.repo }),
        "merge request",
      );
      const enqueuedAt = optStr(train, "created_at");
      const id = optInt(train, "id");
      const by = train["user"];
      return {
        pr,
        headSha: str(mr, "sha", "merge request"),
        state: ownValue(ON_TRAIN, status) ?? "unknown",
        ...(enqueuedAt === undefined ? {} : { enqueuedAt }),
        ...(id === undefined ? {} : { id: String(id) }),
        ...(typeof by === "object" && by !== null
          ? { enqueuedBy: actorOf(by, "merge train car user") }
          : {}),
      };
    },
    enqueue: async (pr, expectedHead) => {
      if (!isFullCommitId(expectedHead)) {
        throw new HostError("validation", "the expected head is not a commit id");
      }
      await remap(
        () =>
          api.json({ method: "POST", path: car(pr), repo: pr.repo, body: { sha: expectedHead } }),
        {
          409: ["head_moved", "the merge request head is not the expected commit"],
          405: ["not_mergeable", "GitLab says the merge request cannot join the train"],
          422: ["not_mergeable", "GitLab could not add the merge request to the train"],
        },
      );
    },
    dequeue: async (pr) => {
      try {
        await api.json({
          method: "POST",
          path: mergeRequestPath(api, pr, "/cancel_auto_merge"),
          repo: pr.repo,
        });
      } catch (err) {
        if (isHostError(err) && err.status === 409 && err.retryClass === "fatal") return;
        throw err;
      }
    },
  };
}

function pipelinePathOf(api: GitLabApi, repo: RepoRef, runId: string): string {
  if (!/^\d+$/u.test(runId)) throw new HostError("validation", "not a pipeline id");
  return api.project(repo, `/pipelines/${runId}`);
}

/**
 * Re-running GitLab CI pipelines: the write half, kept apart from the reads.
 * `rerun` retries the failed and cancelled jobs of a pipeline, which is the
 * only retry GitLab offers for a whole pipeline.
 */
export function gitlabPipelineReruns(api: GitLabApi): CiReruns {
  return {
    rerun: async (repo, runId) => {
      try {
        await api.json({
          method: "POST",
          path: `${pipelinePathOf(api, repo, runId)}/retry`,
          repo,
        });
      } catch (err) {
        // 409: a retry of this pipeline is already under way.
        if (isHostError(err) && err.status === 409 && err.retryClass === "fatal") return;
        throw err;
      }
    },
  };
}

/**
 * Reading GitLab CI pipelines. `failedLog` returns the end of each failed
 * job's log, the whole answer bounded by `maxBytes`; job logs are untrusted
 * text. Read-only: see {@link gitlabPipelineReruns} for the retry.
 */
export function gitlabPipelines(api: GitLabApi): CiPipelines {
  const pipelinePath = (repo: RepoRef, runId: string): string => pipelinePathOf(api, repo, runId);
  return {
    list: async (repo, filter) => {
      const items = await api.all({
        path: api.project(repo, "/pipelines"),
        repo,
        query: { sha: filter.headSha, ref: filter.ref, name: filter.key },
      });
      return items.map((item): PipelineRun => {
        const pipeline = asObject(item, "pipeline");
        const url = optStr(pipeline, "web_url");
        return {
          id: String(int(pipeline, "id", "pipeline")),
          key: optStr(pipeline, "name") ?? optStr(pipeline, "source") ?? "pipeline",
          ref: str(pipeline, "ref", "pipeline"),
          headSha: str(pipeline, "sha", "pipeline"),
          ...checkStateOf(str(pipeline, "status", "pipeline")),
          ...(url === undefined ? {} : { url }),
        };
      });
    },
    failedLog: async (repo, runId, maxBytes) => {
      const jobs = await api.all({
        path: `${pipelinePath(repo, runId)}/jobs`,
        repo,
        query: { "scope[]": "failed" },
      });
      if (jobs.length === 0) return "";
      const share = Math.floor(maxBytes / jobs.length);
      const parts: string[] = [];
      for (const item of jobs) {
        const job = asObject(item, "job");
        const id = int(job, "id", "job");
        const header = `=== job ${str(job, "name", "job")} (${String(id)}) ===\n`;
        const log = await api.text({ path: api.project(repo, `/jobs/${String(id)}/trace`), repo });
        parts.push(header + tailBytes(log, Math.max(0, share - Buffer.byteLength(header) - 1)));
      }
      return tailBytes(parts.join("\n"), maxBytes);
    },
  };
}
