/**
 * One accounted agent run: choose a runner, record the run, reserve budget,
 * run, settle. Shared by every handler that calls a model, so no run can be
 * started without a row and a reservation, and none ends without a settle.
 */
import type { BreakerRecord, BudgetStatus, Logger } from "../../core/types.js";
import { RunnersPausedError, TransientError } from "../../core/types.js";
import { assignFromStore, assignmentLogEvent } from "../../runners/assignment.js";
import { exhaustionEventFor } from "../../runners/breakers.js";
import { enforcementTable, trustedRepoConfigTable } from "../../runners/registry.js";
import type { CapabilityProfile, RunResult, Runner } from "../../runners/types.js";
import type { AgentStepDeps, RoleSettings } from "./ports.js";

/** What a turn runs with. Everything is decided by the host before the model is called. */
export interface TurnInput {
  readonly jobId: string;
  readonly threadKey: string;
  /** Repository slug, for budgets and breakers. */
  readonly repo: string;
  readonly role: string;
  readonly profile: CapabilityProfile;
  readonly settings: RoleSettings;
  /** The thread's round, for runner rotation. */
  readonly round: number;
  /**
   * True only when the pull request is not from a fork and its author is on
   * the allowlist. Anything else keeps runners that read configuration from
   * the checkout away from it.
   */
  readonly repoConfigTrusted: boolean;
  /** Runners that may not take the turn, failover included: those that wrote the change under review. */
  readonly exclude?: readonly string[];
  /** When no other runner can run now, one of `exclude` takes the turn after all. */
  readonly excludeIsPreference?: boolean;
  /** Called before the job goes back to waiting for a pause only a person can end. */
  readonly onHeld?: (held: readonly BreakerRecord[]) => Promise<void>;
  readonly now: Date;
  readonly log: Logger;
}

/** A run that may start: its row exists and its budget is reserved. */
export interface Ticket {
  readonly runId: string;
  /** Where the run's log goes; also on the run's row. */
  readonly transcriptPath: string;
  readonly reservationId: string;
  readonly runner: Runner;
  readonly model?: string;
  readonly effort?: string;
}

/** Why no run may start. Both are stops that need one notice. */
export type TicketRefusal =
  | { readonly kind: "halt"; readonly reason: string }
  | { readonly kind: "budget"; readonly status: BudgetStatus };

/** What one run is given beyond the ticket. */
export interface TurnRun {
  readonly prompt: string;
  readonly nonce: string;
  readonly cwd: string;
  readonly scratchDir: string;
  readonly headSha: string;
  readonly signal: AbortSignal;
  readonly onActivity: () => void;
}

type TurnDeps = Pick<
  AgentStepDeps,
  | "breakers"
  | "runners"
  | "runnerAuth"
  | "runs"
  | "budget"
  | "agents"
  | "onExhaustion"
  | "hostName"
  | "transcriptFor"
>;

/**
 * Chooses a runner, records the run and reserves its budget.
 *
 * Invariants:
 * - A paused role is "not now": it throws `RunnersPausedError`, so the job
 *   is re-queued without spending an attempt. When no pause ends by itself
 *   (none has an end, or the time of its probe went by), `onHeld` is called
 *   first, so somebody is told.
 * - The run's row is written before the reservation and before anything is
 *   started; a refused reservation ends the row again.
 * - Nothing is reserved when a budget would be exceeded.
 */
export async function openTicket(
  deps: TurnDeps,
  input: TurnInput,
): Promise<Ticket | TicketRefusal> {
  const { settings, role, threadKey, repo } = input;
  const candidates = {
    assignment: settings.assignment,
    round: input.round,
    enforcement: enforcementTable(deps.runners, input.profile),
    requiresTrustedRepoConfig: trustedRepoConfigTable(
      deps.runners,
      (id) => deps.runnerAuth(id).mode,
    ),
    repoConfigTrusted: input.repoConfigTrusted,
  };
  const { exclude = [] } = input;
  const subject = { threadKey, repo };
  let decision = await assignFromStore(deps.breakers, subject, input.now, {
    ...candidates,
    exclude,
  });
  if (decision.kind !== "run" && exclude.length > 0 && input.excludeIsPreference === true) {
    decision = await assignFromStore(deps.breakers, subject, input.now, candidates);
    if (decision.kind === "run") {
      input.log.event("assignment.same-agent", { role, runner: decision.runnerId });
    }
  }
  const logged = assignmentLogEvent(role, decision);
  if (logged !== null) input.log.event(logged.event, logged.fields);
  if (decision.kind === "paused") {
    const { held, retryAt } = decision;
    // A time that has passed and still pauses is a probe nobody made: it does not end by itself.
    const ends = retryAt !== undefined && retryAt > input.now;
    if (held !== undefined && !ends) await input.onHeld?.(held);
    throw new RunnersPausedError(decision.reason, decision.retryAt);
  }
  if (decision.kind === "halt") return { kind: "halt", reason: decision.reason };
  const runner = deps.runners.get(decision.runnerId);
  if (runner === undefined) {
    return { kind: "halt", reason: `Runner ${decision.runnerId} is assigned but not configured.` };
  }
  const model = decision.model ?? runner.defaults.model;
  const transcriptPath = deps.transcriptFor({ threadKey, role });
  const row = await deps.runs.start({
    jobId: input.jobId,
    threadKey,
    role,
    runner: runner.id,
    model: model ?? null,
    host: deps.hostName,
    resultPath: null,
    transcriptPath,
  });
  const reserved = await deps.budget.reserve(
    { runId: row.id, threadKey, repo, runner: runner.id },
    settings.estimate,
  );
  if (!reserved.ok) {
    await deps.runs.finish(row.id, { state: "exited", exitCode: null, failure: "budget" });
    return { kind: "budget", status: reserved.status };
  }
  return {
    runId: row.id,
    transcriptPath,
    reservationId: reserved.reservation.id,
    runner,
    ...(model === undefined ? {} : { model }),
    ...(decision.effort === undefined ? {} : { effort: decision.effort }),
  };
}

/**
 * Runs one ticket and settles its budget.
 *
 * Invariants:
 * - The reservation is settled with the run's usage whatever the run's
 *   result, or released when nothing ran. A settle that reports the usage
 *   was not recorded is a fault and fails the job: spend is never silently
 *   lost.
 * - The agent gets a mandatory result nonce and no code-host credential.
 */
export async function runTicket(
  deps: TurnDeps,
  input: TurnInput,
  ticket: Ticket,
  run: TurnRun,
): Promise<RunResult> {
  const { settings } = input;
  let result: RunResult;
  try {
    result = await deps.agents.run(ticket.runner, {
      runId: ticket.runId,
      threadKey: input.threadKey,
      role: input.role,
      profile: input.profile,
      cwd: run.cwd,
      prompt: run.prompt,
      auth: deps.runnerAuth(ticket.runner.id),
      timeoutMs: settings.timeoutMs,
      scratchDir: run.scratchDir,
      transcriptPath: ticket.transcriptPath,
      headSha: run.headSha,
      resultNonce: run.nonce,
      onActivity: run.onActivity,
      signal: run.signal,
      ...(settings.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: settings.idleTimeoutMs }),
      ...(ticket.model === undefined ? {} : { model: ticket.model }),
      ...(ticket.effort === undefined ? {} : { effort: ticket.effort }),
    });
  } catch (error) {
    await deps.budget.release(ticket.reservationId);
    throw error;
  }
  if (!(await deps.budget.settle(ticket.reservationId, result.usage))) {
    input.log.event("budget.settle.unrecorded", { run: ticket.runId, runner: ticket.runner.id });
    throw new Error("the usage of an agent run could not be recorded");
  }
  return result;
}

/** The result of running a prompt to an answer, across provider exhaustion. */
export type TurnOutcome =
  | {
      readonly kind: "ran";
      readonly ticket: Ticket;
      readonly result: RunResult;
      /**
       * Every runner started for the turn, in order. After a failover the
       * earlier ones may have changed the checkout too.
       */
      readonly started: readonly string[];
    }
  | TicketRefusal;

/**
 * Runs a prompt, moving to a failover runner when a provider reports
 * exhaustion.
 *
 * Invariants:
 * - Provider exhaustion goes through the exhaustion policy, which opens the
 *   breaker; the next assignment then picks a failover runner or reports a
 *   pause. The loop is bounded by the number of configured runners.
 * - Overload and launch failures are transient: retried with backoff by the
 *   worker, never treated as exhaustion and never as a verdict.
 */
export async function runTurn(
  deps: TurnDeps,
  input: TurnInput,
  run: TurnRun,
  first?: Ticket,
): Promise<TurnOutcome> {
  let ticket: Ticket | TicketRefusal | undefined = first;
  const started: string[] = [];
  for (let tries = 0; tries <= deps.runners.ids().length; tries += 1) {
    ticket ??= await openTicket(deps, input);
    if ("kind" in ticket) return ticket;
    started.push(ticket.runner.id);
    const result = await runTicket(deps, input, ticket, run);
    const failure = result.failure;
    const event = result.ok
      ? null
      : exhaustionEventFor(ticket.runner.id, failure, ticket.runner.local);
    if (event !== null) {
      await deps.onExhaustion(event, { threadKey: input.threadKey, role: input.role });
      ticket = undefined;
      continue;
    }
    if (!result.ok && (failure.class === "capacity" || failure.class === "launch")) {
      throw new TransientError(`the agent could not run (${failure.class})`);
    }
    return { kind: "ran", ticket, result, started };
  }
  throw new RunnersPausedError("every runner for the role reported exhaustion");
}
