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

/** Where the caller counts its turns. */
export interface TurnCount {
  /** Called right before the agent starts, when nothing else can refuse the turn. */
  begin(): Promise<void>;
  /** Called when it is certain that no model started after all, as with an overloaded provider. */
  undo(): Promise<void>;
}

/** Owns checkout lifetime and maps every accounted run to the planner/build turn contract. */
export function createIssueTurns(options: IssueTurnOptions): Pick<PlanRunPorts, "close"> & {
  readonly ask: (prompt: string, count?: TurnCount) => Promise<PlanTurn>;
  readonly processLeft: () => boolean;
  readonly checkout: () => Promise<IssueCheckout | null>;
} {
  const { ctx, repo, settings } = options;
  const { job, log, clock } = ctx;
  const deps = { ...options.deps, trustedLabels: () => Promise.resolve(options.labels) };
  const look = deps.readingLook();
  let checkout: IssueCheckout | null = null;
  let processLeft = false;
  /** Whether the checkout can be worked in; null: not tried yet. It is tried once. */
  let prepared: boolean | null = null;

  const ensureCheckout = async (): Promise<IssueCheckout | null> => {
    checkout ??= await options.acquire();
    if (checkout === null) return null;
    prepared ??= (await options.prepare?.(checkout)) ?? true;
    return prepared ? checkout : null;
  };

  const ask = async (prompt: string, count?: TurnCount): Promise<PlanTurn> => {
    let available: IssueCheckout | null;
    const turn: TurnInput = {
      jobId: job.id,
      threadKey: job.threadKey,
      repo: repo.slug,
      repository: repo,
      role: options.role,
      profile: options.profile,
      settings,
      turns: options.turns,
      // The checkout starts from the default branch, which only people with write access change.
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
      available = await ensureCheckout();
      if (available === null) {
        await giveBack();
        return {
          kind: "failed",
          reason: checkout === null ? "base-moved" : "build-prepare-failed",
          transient: true,
        };
      }
      await options.onTurn(ticket.turnOf);
      await count?.begin();
    } catch (error) {
      await giveBack();
      throw error;
    }
    const evidence = { mayHaveStarted: false };
    const run: TurnRun = {
      prompt,
      evidence,
      nonce: options.nonce,
      cwd: available.cwd,
      scratchDir: available.scratchDir,
      workspaceId: available.workspaceId,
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
      // An overloaded provider or a failed start. A pause goes on to the queue.
      if (error instanceof TransientError) {
        return { kind: "failed", reason: "agent-unavailable", transient: true };
      }
      throw error;
    } finally {
      if (!evidence.mayHaveStarted) await count?.undo();
    }
    if (ran.kind !== "ran") return { kind: "refused", refusal: ran };
    if (processLeft) return { kind: "failed", reason: "process-left", transient: true };
    const { result } = ran;
    if (result.ok) return { kind: "answer", text: result.finalMessage, runners: ran.started };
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
