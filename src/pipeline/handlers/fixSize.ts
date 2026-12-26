/** What the fix handler does about the size of a round: ask before the push, and record what became of it. */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { FIX_SIZE_EFFECT, toFixSizeDetail } from "../limits/fixGrowth.js";
import type { FixSizeRow } from "../limits/fixGrowth.js";
import type { Scope } from "./common.js";
import { liveKeyOf, SHADOW_FLAG } from "./effect.js";
import { fixClaimsKey } from "./fixClaims.js";
import type { FixCheckout } from "./fixPorts.js";
import type { AnsweredRound } from "./fixPush.js";
import type { AgentStepDeps } from "./ports.js";
import { governRound } from "./shared.js";

/** One round of the fixer: the commit it started from and its number there. */
export interface FixRoundAt {
  readonly threadKey: string;
  readonly startSha: string;
  readonly round: number;
}

/** Writes the row of a round. The newest write wins: only the job that holds the thread writes it. */
async function writeRow(
  deps: AgentStepDeps,
  { host, repo }: Pick<Scope, "host" | "repo">,
  { threadKey, startSha, round }: FixRoundAt,
  row: FixSizeRow,
): Promise<void> {
  const { effects } = deps.kit;
  const shadow = writeModeOf(host, repo) !== "live";
  const key = { threadKey, kind: FIX_SIZE_EFFECT, key: fixClaimsKey(startSha, round) };
  const detail = toFixSizeDetail(row);
  await effects.confirm(
    threadKey,
    FIX_SIZE_EFFECT,
    shadow ? key.key : await liveKeyOf(deps.kit, key),
    shadow ? { ...detail, [SHADOW_FLAG]: true } : detail,
  );
}

/**
 * Records that a round began, right after it was counted. A counted round
 * without this row is one whose size is not known.
 */
export function openFixSize(
  deps: AgentStepDeps,
  scope: Pick<Scope, "host" | "repo">,
  at: FixRoundAt,
): Promise<void> {
  return writeRow(deps, scope, at, { size: null });
}

/** Marks a round whose commit the host could not check: a fault of the host, not an attempt that failed. */
export function markUnjudged(
  deps: AgentStepDeps,
  scope: Pick<Scope, "host" | "repo">,
  at: FixRoundAt,
): Promise<void> {
  return writeRow(deps, scope, at, { size: null, unjudged: "infrastructure" });
}

/** The size of a round that may be pushed. */
export interface JudgedSize {
  /** Stores it. Before a push with null, and after it with what is known of the push. */
  record(landed: boolean | null): Promise<void>;
}

/**
 * Measures the commit a push would send and asks the governor whether the
 * size limits allow it, with their configured actions and extensions: the two
 * on fixes, and those on the whole pull request as it would be with this
 * commit. The push policy checks the hard ceiling of a round again after this.
 *
 * Invariants:
 * - Live and shadow mode ask the same question about the same figure.
 * - A fix that would take the pull request over a limit is refused here. The
 *   next step would stop at the same figure, but with the commit pushed.
 * - Asked about a commit that passed the checks, before anything is sent. A
 *   refusal leaves the work to be preserved.
 */
export async function judgeFixSize(
  deps: AgentStepDeps,
  scene: AnsweredRound,
  checkout: FixCheckout,
  commit: string,
): Promise<{ readonly stopped: OutcomeWithFollowUps } | JudgedSize> {
  const { ctx, scope, threadKey, startSha, round, pull } = scene;
  const { round: made, pull: whole } = await checkout.measure(commit);
  const lines = made.changedLines;
  const governed = await governRound(
    deps,
    {
      ...{ threadKey, headSha: pull.headSha, step: "fix" },
      push: { changedLines: lines, pull: whole },
      ...(startSha === pull.headSha ? {} : { unpushedSha: startSha }),
    },
    ctx.log,
  );
  if (governed.stopped !== null) return governed;
  const size = { commit, lines, before: governed.sizeBefore };
  return {
    record: (landed) =>
      writeRow(deps, scope, { threadKey, startSha, round }, { size: { ...size, landed } }),
  };
}
