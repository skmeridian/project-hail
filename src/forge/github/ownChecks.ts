import { isFullCommitId } from "../../util/commitId.js";
import type { Checks, OwnCheck, RepoRef } from "../types.js";
import { HostError } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import type { WritePacer } from "./pacing.js";

/** What publishing needs: a client whose token may write checks, and who the App is. */
export interface OwnChecksOptions {
  /** Its token carries `checks: write` and nothing else that writes (`forUse("checks")`). */
  readonly api: GitHubApi;
  readonly pacer: WritePacer;
  /** The App's id as GitHub states it, not as the configuration spells the issuer. */
  readonly appId: () => Promise<number>;
}

const OUTCOMES = {
  pending: { status: "in_progress" },
  success: { status: "completed", conclusion: "success" },
  failure: { status: "completed", conclusion: "failure" },
} as const;

/**
 * Hail's own check, as a check run of its GitHub App. Only an App can create
 * check runs, which is what lets a rule accept the name from this App alone.
 *
 * Every call creates a new run: GitHub takes the newest run of a name and an
 * App at a commit. The caller compares with what stands before it calls.
 */
export function createOwnChecks({
  api,
  pacer,
  appId,
}: OwnChecksOptions): Required<Pick<Checks, "ownSource" | "publishOwn">> {
  return {
    // The same form as `checkSourceId` gives a run of an App.
    ownSource: async () => `app:${String(await appId())}`,
    publishOwn: async (repo: RepoRef, check: OwnCheck): Promise<void> => {
      if (!isFullCommitId(check.sha)) {
        throw new HostError("validation", "a check is published on a full commit id");
      }
      await pacer.run(undefined, () =>
        api.rest({
          method: "POST",
          path: `${repoPath(repo)}/check-runs`,
          repo,
          body: {
            name: check.name,
            head_sha: check.sha,
            ...OUTCOMES[check.state],
            output: { title: check.summary, summary: check.summary },
          },
        }),
      );
    },
  };
}
