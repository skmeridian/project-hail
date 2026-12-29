import { createHash } from "node:crypto";

import { isFullCommitId } from "../util/commitId.js";
import { parseIssueThreadKey } from "../util/threadKey.js";
import type { IssueThreadRef } from "../util/threadKey.js";
import type { BuildBundle, BuildResultStore, StoredBuildResult } from "./buildResults.js";
import { MAX_BUILD_BUNDLE_BYTES } from "./buildResults.js";
import type { Db } from "./db.js";
import { fencedWrite } from "./ownershipFence.js";
import type { FencedStoreOptions } from "./ownershipFence.js";

const digestOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function issueOf(threadKey: string): IssueThreadRef {
  const issue = parseIssueThreadKey(threadKey);
  // Never a silent no: whoever saves believes afterwards that the build is safe.
  if (issue === null) throw new TypeError("a build result belongs to an issue");
  return issue;
}

/**
 * Finished builds in Postgres (`migrations/255_build_result.sql`), under the
 * immutable identity of the issue. An issue in shadow mode is never built, so
 * nothing here asks for the mode.
 */
export class PgBuildResultStore implements BuildResultStore {
  constructor(
    private readonly db: Db,
    private readonly options: FencedStoreOptions,
  ) {}

  /**
   * Invariants:
   * - Only the issue's row in state `building`, in the same round, gets a
   *   result. Its lock puts two workers one after the other.
   * - The result that the row names stays until the row names another one.
   *
   * @throws when the row has moved on: the build must not count as saved
   */
  async save(
    threadKey: string,
    { headSha, parentSha, remoteSha, bundle }: BuildBundle,
    { planDigest, round }: { readonly planDigest: string; readonly round: number },
    at: Date,
  ): Promise<void> {
    const { forgeId, repoId, number } = issueOf(threadKey);
    if (bundle.byteLength > MAX_BUILD_BUNDLE_BYTES)
      throw new RangeError("build result bundle exceeds the storage limit");
    if (
      ![headSha, parentSha, remoteSha].every(isFullCommitId) ||
      !/^[a-f0-9]{64}$/u.test(planDigest)
    )
      throw new TypeError("build result identity is invalid");
    const issue = [forgeId, repoId, number, round] as const;
    await fencedWrite(this.db, this.options.fence, threadKey, "replay-safe", async (tx) => {
      const held = await tx.query(
        `SELECT 1 FROM build_item
          WHERE forge = $1 AND repo_id = $2 AND issue = $3 AND round = $4 AND state = 'building'
            FOR UPDATE`,
        issue,
      );
      if (held.rows.length !== 1) throw new Error("the issue is not being built in this round");
      // The same commit may be saved again after a damaged one was found, so the bytes are replaced.
      await tx.query(
        `INSERT INTO build_result
           (forge, repo_id, issue, round, commit_sha, base_sha, parent_sha, plan_digest, sha256, bundle, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (forge, repo_id, issue, round, commit_sha) DO UPDATE
           SET base_sha = EXCLUDED.base_sha, parent_sha = EXCLUDED.parent_sha,
               plan_digest = EXCLUDED.plan_digest, sha256 = EXCLUDED.sha256, bundle = EXCLUDED.bundle`,
        [
          ...[...issue, headSha, remoteSha, parentSha, planDigest, digestOf(bundle)],
          ...[Buffer.from(bundle), at],
        ],
      );
      await tx.query(
        `DELETE FROM build_result r USING build_item i
          WHERE i.forge = r.forge AND i.repo_id = r.repo_id AND i.issue = r.issue
            AND r.forge = $1 AND r.repo_id = $2 AND r.issue = $3
            AND NOT (r.round = $4 AND r.commit_sha = $5)
            AND i.result->>'commit' IS DISTINCT FROM r.commit_sha`,
        [...issue, headSha],
      );
    });
  }

  async read(threadKey: string, commit: string): Promise<StoredBuildResult | null> {
    const { forgeId, repoId, number } = issueOf(threadKey);
    const found = await this.db.query<{
      readonly round: number;
      readonly base_sha: string;
      readonly parent_sha: string;
      readonly plan_digest: string;
      readonly sha256: string;
      readonly bundle: Uint8Array;
      readonly created_at: Date;
    }>(
      `SELECT round, base_sha, parent_sha, plan_digest, sha256, bundle, created_at
         FROM build_result
        WHERE forge = $1 AND repo_id = $2 AND issue = $3 AND commit_sha = $4
        ORDER BY round DESC LIMIT 1`,
      [forgeId, repoId, number, commit],
    );
    const row = found.rows[0];
    if (row === undefined || digestOf(row.bundle) !== row.sha256) return null;
    return {
      ...{ headSha: commit, parentSha: row.parent_sha, remoteSha: row.base_sha },
      ...{ bundle: new Uint8Array(row.bundle), planDigest: row.plan_digest },
      ...{ round: row.round, createdAt: row.created_at },
    };
  }
}
