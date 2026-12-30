import type { Db } from "./db.js";
import { formatIssueThreadKey } from "../util/threadKey.js";

/** Effect kind: what became of the branch of an ended build, thread of the issue, key the branch. */
export const LEFT_BRANCH_EFFECT = "build.left-branch";

/** The branch of an ended build that no pull request is on record for. */
export interface LeftBranch {
  readonly forge: string;
  readonly repoId: string;
  readonly repo: string;
  readonly issue: number;
  readonly branch: string;
  /** The commit that Hail saved, and pushed nowhere but to this branch. */
  readonly commit: string;
}

export type LeftBranchEnd = "removed" | "gone" | "moved" | "has-pull-request";

/** The branches that builds left behind. */
export class PgLeftBranches {
  constructor(private readonly db: Pick<Db, "query">) {}

  /**
   * Those whose build ended before `endedBefore`, in these repositories. One
   * that was looked at in vain goes behind the others.
   */
  async due(
    repos: readonly { readonly forgeId: string; readonly slug: string }[],
    endedBefore: Date,
    most: number,
  ): Promise<readonly LeftBranch[]> {
    const { rows } = await this.db.query<LeftBranch>(
      `SELECT i.forge, i.repo_id AS "repoId", i.repo, i.issue, i.branch, i.result->>'commit' AS commit
         FROM build_item i
         LEFT JOIN effect e ON e.kind = $3 AND e.key = i.branch
          AND e.thread_key = 'issue:' || i.forge || '@' || i.repo_id || '#' || i.issue
        WHERE (i.forge, lower(i.repo)) IN (SELECT * FROM unnest($1::text[], $2::text[]))
          AND i.state IN ('stopped', 'done') AND i.pull_number IS NULL AND i.updated_at < $4
          AND i.branch LIKE 'hail/issue-%' AND i.result->>'commit' IS NOT NULL
          AND e.state IS DISTINCT FROM 'confirmed'
        ORDER BY COALESCE(e.updated_at, i.updated_at), i.forge, i.repo_id, i.issue
        LIMIT $5`,
      [
        repos.map(({ forgeId }) => forgeId),
        repos.map(({ slug }) => slug.toLowerCase()),
        ...[LEFT_BRANCH_EFFECT, endedBefore, most],
      ],
    );
    return rows;
  }

  /** `null`: it is looked at now, and may be again. An end is final. */
  async note(
    { forge, repoId, issue, branch }: LeftBranch,
    end: LeftBranchEnd | null,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO effect (thread_key, kind, key, state, detail)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (thread_key, kind, key) DO UPDATE
         SET state = EXCLUDED.state, detail = EXCLUDED.detail, updated_at = now()
       WHERE effect.state <> 'confirmed'`,
      [
        ...[formatIssueThreadKey(forge, repoId, issue), LEFT_BRANCH_EFFECT, branch],
        ...[end === null ? "attempted" : "confirmed", JSON.stringify({ reason: end })],
      ],
    );
  }
}
