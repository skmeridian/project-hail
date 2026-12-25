import type { ChangedFile, Mergeability, PrFilter, PrRef, PrSize } from "../types.js";
import type { PullRequest, PullRequests, RepoRef } from "../types.js";
import { assertOwnRepo, repoPath } from "./context.js";
import type { GiteaContext } from "./context.js";
import { toChangedFile, toMergeability, toPullRequest } from "./mappers.js";
import { listAll } from "./paginate.js";
import { asWire, int, isWire, optInt, optStr } from "./wire.js";
import { HostError } from "../types.js";

/** The read half of {@link PullRequests}. */
export type PullReads = Pick<
  PullRequests,
  "get" | "list" | "mergeability" | "size" | "files" | "diff"
>;

/** Path of one pull request. */
export function pullPath(pr: PrRef, suffix = ""): string {
  return repoPath(pr.repo, `/pulls/${String(pr.number)}${suffix}`);
}

/** Fetches the raw pull request object; the single read behind `get`, `mergeability` and `size`. */
export async function fetchPull(context: GiteaContext, pr: PrRef): Promise<unknown> {
  assertOwnRepo(context, pr.repo);
  const response = await context.transport.request({
    method: "GET",
    path: pullPath(pr),
    repo: pr.repo,
  });
  return response.json;
}

function olderThan(item: unknown, sinceMs: number): boolean {
  if (!isWire(item)) return false;
  const updated = Date.parse(optStr(item, "updated_at") ?? "");
  return !Number.isNaN(updated) && updated < sinceMs;
}

function matches(pull: PullRequest, filter: PrFilter, sinceMs: number | undefined): boolean {
  if (filter.state !== undefined && filter.state !== "all" && pull.state !== filter.state) {
    return false;
  }
  if (filter.headBranch !== undefined && pull.headBranch !== filter.headBranch) return false;
  if (filter.baseBranch !== undefined && pull.baseBranch !== filter.baseBranch) return false;
  if (filter.label !== undefined && !pull.labels.includes(filter.label)) return false;
  if (sinceMs !== undefined) {
    const updated = Date.parse(pull.updatedAt);
    // An unreadable time is kept: dropping it could hide a change from polling.
    if (!Number.isNaN(updated) && updated < sinceMs) return false;
  }
  return true;
}

/**
 * Pull request reads. Each call re-reads from the forge; nothing is cached
 * here, so a gate that asks twice sees a head that moved in between.
 */
export function createPullReads(context: GiteaContext): PullReads {
  return {
    async get(pr: PrRef): Promise<PullRequest> {
      return toPullRequest(await fetchPull(context, pr), pr.repo);
    },

    async list(repo: RepoRef, filter: PrFilter = {}): Promise<PullRequest[]> {
      assertOwnRepo(context, repo);
      const sinceMs =
        filter.updatedSince === undefined ? undefined : Date.parse(filter.updatedSince);
      if (sinceMs !== undefined && Number.isNaN(sinceMs)) {
        throw new HostError("validation", "updatedSince is not a timestamp");
      }
      // The forge knows only `open` and `closed`; merged is a closed pull request.
      const state =
        filter.state === undefined || filter.state === "open"
          ? "open"
          : filter.state === "all"
            ? "all"
            : "closed";
      const raw = await listAll(context, repoPath(repo, "/pulls"), {
        repo,
        query: { state, sort: "recentupdate" },
        // Newest first, but one row out of order must not hide the rest: only a page with
        // nothing recent on it ends the read.
        ...(sinceMs === undefined
          ? {}
          : {
              stopAfter: (page) =>
                page.length > 0 && page.every((item) => olderThan(item, sinceMs)),
            }),
      });
      // Forgejo documents a null entry for a pull request it failed to load.
      if (raw.some((item) => item === null)) {
        throw new HostError("truncated", "the forge could not load every pull request");
      }
      return raw
        .map((item) => toPullRequest(item, repo))
        .filter((pull) => matches(pull, { ...filter, state: filter.state ?? "open" }, sinceMs));
    },

    async mergeability(pr: PrRef): Promise<Mergeability> {
      return toMergeability(await fetchPull(context, pr));
    },

    async size(pr: PrRef): Promise<PrSize> {
      const wire = asWire(await fetchPull(context, pr), "pull request");
      return {
        changedFiles: int(wire, "changed_files", "pull request"),
        additions: optInt(wire, "additions") ?? null,
        deletions: optInt(wire, "deletions") ?? null,
      };
    },

    async files(pr: PrRef): Promise<ChangedFile[]> {
      assertOwnRepo(context, pr.repo);
      const raw = await listAll(context, pullPath(pr, "/files"), { repo: pr.repo });
      return raw.map(toChangedFile);
    },

    async diff(pr: PrRef): Promise<string> {
      assertOwnRepo(context, pr.repo);
      const response = await context.transport.request({
        method: "GET",
        path: pullPath(pr, ".diff"),
        headers: { accept: "text/plain" },
        repo: pr.repo,
      });
      return response.text;
    },
  };
}
