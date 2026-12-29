/** The planner's accounted agent runs: a read-only checkout of the base commit and at most two questions. */
import { TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { openTicket, runTurn } from "./agentTurn.js";
import type { TurnInput, TurnRun } from "./agentTurn.js";
import type { HandlerDeps } from "./deps.js";
import type { AgentStepDeps, RoleSettings } from "./ports.js";
import { PlanStoppedError } from "./planRun.js";
import type { PlanRunPorts, PlanStop, PlanTurn } from "./planRun.js";
import { CONSENT_LOOK_MS, CONSENT_RETRY_MS, watchRuns } from "./runWatch.js";
import type { RunCheckFactory } from "./runWatch.js";
import { ownershipLost } from "./common.js";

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

type TurnPorts = Parameters<typeof runTurn>[0];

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
  const { ctx, repo, baseCommit, settings } = options;
  const { job, log, clock } = ctx;
  const deps = {
    ...options.deps,
    trustedLabels: () => Promise.resolve(options.labels),
  };
  const look = deps.readingLook();
  let checkout: BaseCheckout | null = null;
  let processLeft = false;

  const ask = async (prompt: string): Promise<PlanTurn> => {
    const turn: TurnInput = {
      jobId: job.id,
      threadKey: job.threadKey,
      repo: repo.slug,
      repository: repo,
      role: "plan",
      profile: "read-only",
      settings,
      turns: options.turns,
      // The checkout holds the base branch, which only people with write access change.
      repoConfigTrusted: true,
      bars: [],
      look,
      queuedAt: job.createdAt,
      now: clock.now(),
      log,
    };
    const ticket = await openTicket(deps, turn);
    if ("kind" in ticket) return { kind: "refused", refusal: ticket };
    const giveBack = async (): Promise<void> => {
      await deps.budget.release(ticket.reservationId);
      await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: null });
    };
    try {
      checkout ??= await options.checkouts.acquire({
        ...{ repo, threadKey: job.threadKey, jobId: job.id },
        ...{ branch: options.branch, commit: baseCommit, signal: ctx.signal },
      });
    } catch (error) {
      await giveBack();
      throw error;
    }
    if (checkout === null) {
      await giveBack();
      return { kind: "failed", reason: "base-moved", transient: true };
    }
    try {
      await options.onTurn(ticket.turnOf);
    } catch (error) {
      await giveBack();
      throw error;
    }
    const run: TurnRun = {
      prompt,
      nonce: options.nonce,
      cwd: checkout.cwd,
      scratchDir: checkout.scratchDir,
      workspaceId: checkout.workspaceId,
      headSha: baseCommit,
      watch: watchRuns(options.deps.kit, ctx, [planCheck(repo, options.checkStop)]),
      onActivity: () => ctx.activity(),
      onProcessLeft: () => {
        processLeft = true;
      },
    };
    let ran;
    try {
      ran = await runTurn(deps, turn, run, ticket);
    } catch (error) {
      // An overloaded provider or a failed start. A pause goes on to the queue.
      if (error instanceof TransientError) {
        return { kind: "failed", reason: "agent-unavailable", transient: true };
      }
      throw error;
    }
    if (ran.kind !== "ran") return { kind: "refused", refusal: ran };
    const { result } = ran;
    if (processLeft) return { kind: "failed", reason: "process-left", transient: true };
    if (result.ok) return { kind: "answer", text: result.finalMessage };
    if (result.timedOut) return { kind: "failed", reason: "timeout", transient: false };
    if (result.idleKilled) return { kind: "failed", reason: "idle", transient: true };
    return { kind: "failed", reason: result.failure.class, transient: false };
  };

  return {
    ask,
    close: async () => {
      const made = checkout;
      checkout = null;
      await made?.release({ processLeft });
    },
  };
}
