/** Accounted turns for issue work, shared by the planner and builder. */
import { TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { openTicket, runTurn } from "./agentTurn.js";
import type { TurnInput, TurnRun } from "./agentTurn.js";
import type { AgentStepDeps, RoleSettings } from "./ports.js";
import type { PlanRunPorts, PlanStop, PlanTurn } from "./planRun.js";
import { planCheck } from "./planTurn.js";
import { watchRuns } from "./runWatch.js";

export interface IssueCheckout {
  readonly cwd: string;
  readonly scratchDir: string;
  readonly workspaceId: string;
  release(options?: { readonly processLeft?: boolean }): Promise<void>;
}

type TurnPorts = Parameters<typeof runTurn>[0];

export interface IssueTurnOptions {
  readonly deps: TurnPorts & Pick<AgentStepDeps, "kit">;
  readonly ctx: HandlerContext;
  readonly repo: RepoRef;
  readonly role: string;
  readonly profile: TurnInput["profile"];
  readonly settings: RoleSettings;
  readonly labels: readonly string[] | null;
  readonly turns: readonly string[];
  readonly nonce: string;
  readonly headSha: string;
  readonly checkStop: () => Promise<PlanStop | null>;
  readonly acquire: () => Promise<IssueCheckout | null>;
  readonly prepare?: (checkout: IssueCheckout) => Promise<boolean>;
  readonly onTurn: (turnOf: string) => Promise<void>;
}

/** Owns checkout lifetime and maps every accounted run to the planner/build turn contract. */
export function createIssueTurns(options: IssueTurnOptions): Pick<PlanRunPorts, "ask" | "close"> & {
  readonly processLeft: () => boolean;
  readonly checkout: () => Promise<IssueCheckout | null>;
} {
  const { ctx, repo, settings } = options;
  const { job, log, clock } = ctx;
  const deps = { ...options.deps, trustedLabels: () => Promise.resolve(options.labels) };
  const look = deps.readingLook();
  let checkout: IssueCheckout | null = null;
  let processLeft = false;
  let prepared = false;
  let prepareAttempted = false;

  const ensureCheckout = async (): Promise<IssueCheckout | null> => {
    checkout ??= await options.acquire();
    if (checkout === null) return null;
    if (!prepared && options.prepare !== undefined) {
      if (prepareAttempted) return null;
      prepareAttempted = true;
      if (!(await options.prepare(checkout))) return null;
      prepared = true;
    }
    return checkout;
  };

  const ask = async (prompt: string): Promise<PlanTurn> => {
    const turn: TurnInput = {
      jobId: job.id,
      threadKey: job.threadKey,
      repo: repo.slug,
      repository: repo,
      role: options.role,
      profile: options.profile,
      settings,
      turns: options.turns,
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
      const available = await ensureCheckout();
      if (available === null) {
        await giveBack();
        return {
          kind: "failed",
          reason: checkout === null ? "base-moved" : "build-prepare-failed",
          transient: true,
        };
      }
      await options.onTurn(ticket.turnOf);
    } catch (error) {
      await giveBack();
      throw error;
    }
    const run: TurnRun = {
      prompt,
      nonce: options.nonce,
      cwd: checkout?.cwd ?? "",
      scratchDir: checkout?.scratchDir ?? "",
      workspaceId: checkout?.workspaceId ?? "",
      headSha: options.headSha,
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
      if (error instanceof TransientError)
        return { kind: "failed", reason: "agent-unavailable", transient: true };
      throw error;
    }
    if (ran.kind !== "ran") return { kind: "refused", refusal: ran };
    if (processLeft) return { kind: "failed", reason: "process-left", transient: true };
    const { result } = ran;
    if (result.ok) return { kind: "answer", text: result.finalMessage };
    if (result.timedOut) return { kind: "failed", reason: "timeout", transient: false };
    if (result.idleKilled) return { kind: "failed", reason: "idle", transient: true };
    return { kind: "failed", reason: result.failure.class, transient: false };
  };

  return {
    ask,
    processLeft: () => processLeft,
    checkout: ensureCheckout,
    close: async () => {
      const made = checkout;
      checkout = null;
      await made?.release({ processLeft });
    },
  };
}
