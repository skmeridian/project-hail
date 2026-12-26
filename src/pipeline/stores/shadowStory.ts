import type { Db } from "../../core/db.js";
import type { ShadowFile } from "../../core/shadowCommits.js";
import type { ShadowOutcome, StoredShadowDecision } from "../../core/shadowDecisions.js";
import type { VerdictRecord } from "../../core/types.js";
import { SHADOW_EFFECT_TEXT } from "../../forge/writeGuard.js";
import { UNPUSHED_SOURCE } from "../handlers/reviewAtHead.js";
import { storedFindings } from "../handlers/reviewPrompt.js";
import type { StoredFinding } from "../handlers/reviewPrompt.js";
import { FIX_SHADOWED_EFFECT } from "../handlers/shadowLoop.js";

/** A review of one commit. `summary` and `findings` are text of an agent. */
export interface StoryReview {
  readonly kind: "review";
  readonly commit: string;
  readonly source: string;
  readonly verdict: string;
  readonly runner: string | null;
  readonly summary: string;
  readonly findings: readonly StoredFinding[];
  readonly at: Date;
}

/** What is stored of the change a fix made. */
export interface StoryChange {
  /** The first files of the whole change since the head on the code host. Untrusted names. */
  readonly files: readonly ShadowFile[];
  readonly fileCount: number;
  /** False: the patch was too large to be stored. */
  readonly hasPatch: boolean;
}

/** A fix that was made and not pushed. */
export interface StoryFix {
  readonly kind: "fix";
  /** The commit it made. Null: it was too large to be kept. */
  readonly commit: string | null;
  /** Null for a fix that an earlier version of Hail made, or one whose patch is gone. */
  readonly change: StoryChange | null;
  readonly at: Date;
}

/** A text that a live run would have posted. */
export interface StoryComment {
  /** The kind of the effect that was held back. */
  readonly kind: string;
  readonly text: string;
  readonly at: Date;
}

/** Everything Hail did in shadow mode about one commit on the code host. */
export interface HeadStory {
  readonly head: string;
  readonly decision: StoredShadowDecision | null;
  /** In the order of the loop: a review, its fix, the review of that fix, and so on. */
  readonly steps: readonly (StoryReview | StoryFix)[];
  readonly comments: readonly StoryComment[];
}

/** One pull request Hail knows. */
export interface StoryThread {
  readonly threadKey: string;
  readonly repo: string;
  readonly number: number;
}

/** The rows a story is made of. */
export interface StoryRows {
  readonly currentHead: string | null;
  readonly decisions: readonly StoredShadowDecision[];
  readonly reviews: readonly StoryReview[];
  /** One per finished round: the commit it started from, and the one it made. */
  readonly rounds: readonly { readonly from: string; readonly made: string | null; at: Date }[];
  readonly patches: readonly (StoryChange & {
    readonly commit: string;
    readonly remote: string;
    readonly at: Date;
  })[];
  readonly comments: readonly (StoryComment & { readonly head: string | null })[];
}

/** The pull requests a person's text can mean: by number, in one repository when it is named. */
export async function findThreads(
  db: Pick<Db, "query">,
  of: { readonly repo: string | null; readonly number: number },
): Promise<StoryThread[]> {
  const { rows } = await db.query<{ thread_key: string; repo: string; pr: number }>(
    `SELECT thread_key, repo, pr FROM thread
      WHERE pr = $1 AND ($2::text IS NULL OR lower(repo) = lower($2)) ORDER BY thread_key`,
    [of.number, of.repo],
  );
  return rows.map((row) => ({ threadKey: row.thread_key, repo: row.repo, number: row.pr }));
}

/**
 * Puts the rows in the order of the loop, one story per commit on the code
 * host, the current head first and then the newest. Pure.
 *
 * Invariant: a commit of shadow mode belongs to the head it was built on and
 * never has a story of its own, so a review of a stored fix is not taken for
 * a review of the pull request.
 */
export function storiesOf(rows: StoryRows): HeadStory[] {
  const { currentHead, decisions, reviews, rounds, patches, comments } = rows;
  const made = new Set([
    ...rounds.flatMap((round) => (round.made === null ? [] : [round.made])),
    ...patches.map((patch) => patch.commit),
    ...reviews.filter(({ source }) => source === UNPUSHED_SOURCE).map(({ commit }) => commit),
  ]);
  const heads = new Set(
    [
      ...decisions.map((decision) => decision.headSha),
      ...patches.map((patch) => patch.remote),
      ...rounds.map((round) => round.from),
      ...reviews.map((review) => review.commit),
      ...comments.flatMap(({ head }) => (head === null ? [] : [head])),
    ].filter((head) => !made.has(head)),
  );
  const stories = [...heads].map((head): HeadStory => {
    const decision = decisions.find((item) => item.headSha === head) ?? null;
    const steps: (StoryReview | StoryFix)[] = [];
    const commits = new Set<string>();
    const visit = (commit: string): void => {
      if (commits.has(commit)) return;
      commits.add(commit);
      steps.push(...reviews.filter((review) => review.commit === commit));
      const round = rounds.find((item) => item.from === commit);
      if (round === undefined) return;
      const change = patches.find((patch) => patch.commit === round.made) ?? null;
      steps.push({ kind: "fix", commit: round.made, change, at: change?.at ?? round.at });
      if (round.made !== null) visit(round.made);
    };
    visit(head);
    // The record of a round goes when a person asks for another try; its patch stays.
    for (const patch of patches) {
      if (patch.remote !== head || commits.has(patch.commit)) continue;
      steps.push({ kind: "fix", commit: patch.commit, change: patch, at: patch.at });
      visit(patch.commit);
    }
    if (decision !== null) visit(decision.commitSha);
    return {
      ...{ head, decision, steps },
      comments: comments.filter((item) => commits.has(item.head ?? currentHead ?? "")),
    };
  });
  const newest = ({ decision, steps, comments: texts }: HeadStory): number =>
    Math.max(
      decision?.decidedAt.getTime() ?? 0,
      ...[...steps, ...texts].map(({ at }) => at.getTime()),
    );
  const rank = (story: HeadStory): number =>
    story.head === currentHead ? Infinity : newest(story);
  return stories.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(b) - rank(a)));
}

/** Reads the stories of one pull request in shadow mode. Changes nothing, and reads no patch text. */
export async function readStories(
  db: Pick<Db, "query">,
  threadKey: string,
  currentHead: string | null,
): Promise<HeadStory[]> {
  const decisions = await db.query<{
    readonly head_sha: string;
    readonly commit_sha: string;
    readonly outcome: ShadowOutcome;
    readonly detail: Omit<StoredShadowDecision, "threadKey" | "headSha" | "commitSha" | "outcome">;
    readonly first_at: Date;
    readonly decided_at: Date;
    readonly decisions: number;
  }>("SELECT * FROM shadow_decision WHERE thread_key = $1", [threadKey]);
  const reviews = await db.query<{
    readonly head_sha: string;
    readonly source: string;
    readonly verdict: string;
    readonly runner: string | null;
    readonly detail: VerdictRecord["detail"];
    readonly recorded_at: Date;
  }>(
    `SELECT head_sha, source, verdict, runner, detail, recorded_at FROM verdict
      WHERE thread_key = $1 AND shadow ORDER BY seq`,
    [threadKey],
  );
  const patches = await db.query<{
    readonly head_sha: string;
    readonly remote_sha: string;
    readonly files: ShadowFile[];
    readonly file_count: number;
    readonly has_patch: boolean;
    readonly created_at: Date;
  }>(
    `SELECT head_sha, remote_sha, files, file_count, patch IS NOT NULL AS has_patch, created_at
       FROM shadow_patch WHERE thread_key = $1 ORDER BY created_at, head_sha`,
    [threadKey],
  );
  const effects = await db.query<{
    readonly kind: string;
    readonly key: string;
    readonly head: string | null;
    readonly commit: string | null;
    readonly text: string | null;
    readonly created_at: Date;
  }>(
    `SELECT kind, key, head, detail->>'commit' AS commit, detail->>$3 AS text, created_at
       FROM effect
      WHERE thread_key = $1 AND detail->'shadow' = 'true'::jsonb AND (kind = $2 OR detail ? $3)
      ORDER BY created_at, kind, key`,
    [threadKey, FIX_SHADOWED_EFFECT, SHADOW_EFFECT_TEXT],
  );
  return storiesOf({
    currentHead,
    decisions: decisions.rows.map((row) => ({
      ...{ threadKey, headSha: row.head_sha, commitSha: row.commit_sha, outcome: row.outcome },
      ...row.detail,
      ...{ firstAt: row.first_at, decidedAt: row.decided_at, decisions: row.decisions },
    })),
    reviews: reviews.rows.map((row) => {
      const summary = row.detail["summary"];
      return {
        kind: "review" as const,
        ...{ commit: row.head_sha, source: row.source, verdict: row.verdict },
        ...{ runner: row.runner, summary: typeof summary === "string" ? summary : "" },
        ...{ findings: storedFindings(row), at: row.recorded_at },
      };
    }),
    rounds: effects.rows
      .filter((row) => row.kind === FIX_SHADOWED_EFFECT)
      .map((row) => ({ from: row.key, made: row.commit, at: row.created_at })),
    patches: patches.rows.map((row) => ({
      ...{ commit: row.head_sha, remote: row.remote_sha, files: row.files },
      ...{ fileCount: row.file_count, hasPatch: row.has_patch, at: row.created_at },
    })),
    comments: effects.rows.flatMap(({ kind, head, text, created_at: at }) =>
      text === null ? [] : [{ kind, head, text, at }],
    ),
  });
}
