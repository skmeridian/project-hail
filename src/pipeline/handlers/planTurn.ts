/** The planner's accounted agent runs: a read-only checkout of the base commit and at most two questions. */
import type { HandlerContext } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { createIssueTurns } from "./issueTurn.js";
import type { HandlerDeps } from "./deps.js";
import type { AgentStepDeps, RoleSettings } from "./ports.js";
import type { runTurn } from "./agentTurn.js";
import { PlanStoppedError } from "./planRun.js";
import type { PlanRunPorts, PlanStop } from "./planRun.js";
import { CONSENT_LOOK_MS, CONSENT_RETRY_MS } from "./runWatch.js";
import type { RunCheckFactory } from "./runWatch.js";
import { ownershipLost } from "./common.js";

type TurnPorts = Parameters<typeof runTurn>[0];

/** A checkout of one commit of the base branch. No pull request is involved. */
export interface BaseCheckout {
  readonly cwd: string;
  readonly scratchDir: string;
  readonly workspaceId: string;
  release(options?: { readonly processLeft?: boolean }): Promise<void>;
}

/** Makes checkouts of the base branch, from the same mirror and ledger as every other one. */
export interface BaseCheckoutPort {
  /** Null when `commit` is no longer the tip of `branch`: a plan starts from what is there now. */
  acquire(request: {
    readonly repo: RepoRef;
    readonly threadKey: string;
    readonly jobId: string;
    readonly branch: string;
    readonly commit: string;
    readonly signal: AbortSignal;
  }): Promise<BaseCheckout | null>;
}

/** The planner's questions. */
export type PlanTurns = Pick<PlanRunPorts, "ask" | "close">;

/** What {@link createPlanTurns} needs for one issue and one commit. */
export interface PlanTurnOptions {
  readonly deps: TurnPorts & Pick<AgentStepDeps, "kit">;
  readonly ctx: HandlerContext;
  readonly checkouts: BaseCheckoutPort;
  readonly repo: RepoRef;
  readonly branch: string;
  readonly baseCommit: string;
  readonly settings: RoleSettings;
  /** Labels of the issue set by somebody who may choose an agent. Null: not known, so no rule applies. */
  readonly labels: readonly string[] | null;
  /** Whose turns the plans of the repository used, oldest first, for rotation. */
  readonly turns: readonly string[];
  readonly nonce: string;
  readonly checkStop: () => Promise<PlanStop | null>;
  /** Told whose turn it is before the agent starts, so that a crash does not forget it. */
  readonly onTurn: (turnOf: string) => Promise<void>;
}

/**
 * Ends a running planner when its issue was withdrawn, closed or held, or the
 * repository changed its mode. As for a pull request, the event waits behind
 * the running job, so what is queued is looked at every time and the code host
 * only when something new is there, or five minutes after the last time.
 * A read that fails ends nothing and is repeated after a minute.
 */
export function planCheck(
  repo: RepoRef,
  checkStop: () => Promise<PlanStop | null>,
): RunCheckFactory {
  return (deps: HandlerDeps, ctx: HandlerContext) => {
    const now = (): number => ctx.clock.now().getTime();
    const seen = new Set<string>();
    let due = now() + CONSENT_LOOK_MS;
    let notBefore = 0;
    return async () => {
      if (!(await deps.modeHolds(repo))) return { reason: "mode-changed", error: ownershipLost() };
      const { threadKey } = ctx.job;
      const queued = await deps.jobs.list({ threadKey, states: ["queued"] });
      const news = queued
        .map((job) => `${job.id} ${JSON.stringify(job.payload)}`)
        .filter((mark) => !seen.has(mark));
      if (now() < notBefore || (news.length === 0 && now() < due)) return null;
      // Until the read below succeeded: however it fails, it is not repeated at once.
      due = notBefore = now() + CONSENT_RETRY_MS;
      const stop = await checkStop();
      news.forEach((mark) => seen.add(mark));
      notBefore = 0;
      due = now() + CONSENT_LOOK_MS;
      return stop === null ? null : { reason: stop, error: new PlanStoppedError(stop) };
    };
  };
}

/**
 * Builds `ask` and `close` of a planner run.
 *
 * Invariants:
 * - Every question is an accounted run (`openTicket`, `runTurn`): it has a row
 *   and a reservation first, and is settled or given back on every way out.
 * - The checkout is made only when an agent may run, once, at the base commit.
 *   A pause, a busy account and checkouts nobody could remove throw, so the
 *   job waits without spending an attempt.
 * - A checkout that a process still works in is given back as such, and the
 *   answer of that run does not count.
 */
export function createPlanTurns(options: PlanTurnOptions): PlanTurns {
  return createIssueTurns({
    deps: options.deps,
    ctx: options.ctx,
    repo: options.repo,
    role: "plan",
    profile: "read-only",
    settings: options.settings,
    labels: options.labels,
    turns: options.turns,
    nonce: options.nonce,
    headSha: options.baseCommit,
    checkStop: options.checkStop,
    acquire: () =>
      options.checkouts.acquire({
        repo: options.repo,
        threadKey: options.ctx.job.threadKey,
        jobId: options.ctx.job.id,
        branch: options.branch,
        commit: options.baseCommit,
        signal: options.ctx.signal,
      }),
    onTurn: options.onTurn,
  });
}
