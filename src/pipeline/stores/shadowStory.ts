import { isSettledConflict } from "../../core/artifacts.js";
import type { Db } from "../../core/db.js";
import type { ShadowFile } from "../../core/shadowCommits.js";
import type { ShadowOutcome, StoredShadowDecision } from "../../core/shadowDecisions.js";
import type { VerdictRecord } from "../../core/types.js";
import { SHADOW_EFFECT_TEXT } from "../../forge/writeGuard.js";
import { TERMINAL_NOTICE_EFFECT } from "../handlers/common.js";
import { UNPUSHED_SOURCE } from "../handlers/reviewAtHead.js";
import { storedFindings } from "../handlers/reviewPrompt.js";
import type { StoredFinding } from "../handlers/reviewPrompt.js";
import { FIX_SHADOWED_EFFECT } from "../handlers/shadowLoop.js";
import { WRITE_EFFECTS, writeOf } from "./shadowWrites.js";
import type { StoryWrite } from "./shadowWrites.js";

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

/**
 * A settled conflict that could not be stored. `why` is a `keepSettled` answer
 * besides `"kept"`, kept as the `kept` key of the terminal notice.
 */
export interface StoryUnkept {
  readonly why: "too-large" | "failed";
  readonly at: Date;
}

/** Work that is no fix, stored for a person (`hail patch export`). */
export interface StoryKeptWork {
  readonly id: string;
  /** What an agent wrote to settle a conflict with the base branch. False: work of a run that ended without a fix. */
  readonly settledConflict: boolean;
  /** The commit it was made on: one on the code host, or a stored fix. */
  readonly commit: string;
  readonly bytes: number;
  readonly at: Date;
}

/** Everything Hail did in shadow mode about one commit on the code host. */
export interface HeadStory {
  readonly head: string;
  readonly decision: StoredShadowDecision | null;
  /** In the order of the loop: a review, its fix, the review of that fix, and so on. */
  readonly steps: readonly (StoryReview | StoryFix)[];
  readonly comments: readonly StoryComment[];
  /** What else a live run would have done on the code host, in the order of time. */
  readonly writes: readonly StoryWrite[];
  /** Work that became no fix, in the order of time. */
  readonly kept: readonly StoryKeptWork[];
  /** Settled conflicts that could not be stored, in the order of time. */
  readonly unkept: readonly StoryUnkept[];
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
  /** Without the pushes: those are the rounds and the patches. Each names the commit it was about. */
  readonly writes: readonly (StoryWrite & { readonly head: string })[];
  readonly kept: readonly StoryKeptWork[];
  /** Each names the head on the code host it was made on. */
  readonly unkept: readonly (StoryUnkept & { readonly head: string })[];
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
 * a review of the pull request. Kept work belongs to the commit it was made
 * on. It makes a story of its own only for the current head, because a run in
 * live mode keeps its work too. A settled conflict that could not be stored
 * is told the same way, on the head it was made on.
 */
export function storiesOf(rows: StoryRows): HeadStory[] {
  const { currentHead, decisions, reviews, rounds, patches, comments, writes, kept, unkept } = rows;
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
      ...writes.map((write) => write.head),
      ...kept.flatMap(({ commit }) => (commit === currentHead ? [commit] : [])),
      ...unkept.flatMap((item) => (item.head === currentHead ? [item.head] : [])),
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
    // A live run pushes each fix, and it is stored only after every check that comes before a push.
    const pushes = steps.flatMap((step): StoryWrite[] =>
      step.kind === "fix" && step.commit !== null
        ? [{ kind: "push", target: step.commit, at: step.at }]
        : [],
    );
    const others = writes.filter((write) => commits.has(write.head));
    return {
      ...{ head, decision, steps },
      comments: comments.filter((item) => commits.has(item.head ?? currentHead ?? "")),
      writes: [...pushes, ...others]
        .map(({ kind, target, at }) => ({ kind, target, at }))
        .sort((a, b) => a.at.getTime() - b.at.getTime()),
      kept: kept.filter(({ commit }) => commits.has(commit)),
      unkept: unkept.filter((item) => commits.has(item.head)).map(({ why, at }) => ({ why, at })),
    };
  });
  const newest = ({
    decision,
    steps,
    comments: texts,
    writes: held,
    unkept: lost,
  }: HeadStory): number =>
    Math.max(
      decision?.decidedAt.getTime() ?? 0,
      ...[...steps, ...texts, ...held, ...lost].map(({ at }) => at.getTime()),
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
    readonly mode: string | null;
    readonly text: string | null;
    readonly created_at: Date;
  }>(
    `SELECT kind, key, head, detail->>'commit' AS commit, detail->>'mode' AS mode,
            detail->>$3 AS text, created_at
       FROM effect
      WHERE thread_key = $1 AND detail->'shadow' = 'true'::jsonb
        AND (kind = ANY($2::text[]) OR detail ? $3)
      ORDER BY created_at, kind, key`,
    [threadKey, [FIX_SHADOWED_EFFECT, ...WRITE_EFFECTS], SHADOW_EFFECT_TEXT],
  );
  const unkept = await db.query<{
    readonly head: string;
    readonly kept: string | null;
    readonly created_at: Date;
  }>(
    `SELECT head, detail->>'kept' AS kept, created_at FROM effect
      WHERE thread_key = $1 AND kind = $2 AND head IS NOT NULL AND detail ? 'kept'
      ORDER BY created_at, head`,
    [threadKey, TERMINAL_NOTICE_EFFECT],
  );
  const kept = await db.query<{
    readonly id: string;
    readonly run_id: string;
    readonly base_sha: string;
    readonly bytes: number;
    readonly created_at: Date;
  }>(
    `SELECT id, run_id, base_sha, bytes::float8 AS bytes, created_at FROM preserved_work
      WHERE thread_key = $1 ORDER BY created_at, id`,
    [threadKey],
  );
  return storiesOf({
    currentHead,
    kept: kept.rows.map((row) => ({
      ...{ id: row.id, commit: row.base_sha, bytes: row.bytes, at: row.created_at },
      settledConflict: isSettledConflict({ runId: row.run_id }),
    })),
    unkept: unkept.rows.flatMap((row) => {
      // Answers of keepSettled besides "kept". Anything else is not this fact.
      const why = row.kept === "too-large" || row.kept === "failed" ? row.kept : null;
      return why === null ? [] : [{ head: row.head, why, at: row.created_at }];
    }),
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
    writes: effects.rows.flatMap((row) => {
      const write = writeOf(row);
      // Every one of these rows names its commit. One that did not could only be guessed at.
      return write === null || row.head === null
        ? []
        : [{ ...write, head: row.head, at: row.created_at }];
    }),
  });
}
