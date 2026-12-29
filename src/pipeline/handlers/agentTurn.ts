/**
 * One accounted agent run: choose a runner, record the run, reserve budget,
 * run, settle. Shared by every handler that calls a model, so no run can be
 * started without a row and a reservation, and none ends without a settle.
 */
import type { BreakerRecord, BudgetStatus, Logger, NewAgentRun } from "../../core/types.js";
import {
  AccountBusyError,
  CheckoutsLeftError,
  RunnersPausedError,
  TransientError,
} from "../../core/types.js";
import { chooseFromStore, loggedChoice, wantedLabels } from "../../runners/choice.js";
import { exhaustionEventFor } from "../../runners/breakers.js";
import { BUDGET_PAUSE } from "../exhaustion.js";
import { enforcementTable, trustedRepoConfigTable } from "../../runners/registry.js";
import type {
  AssignmentDecision,
  Bar,
  CapabilityProfile,
  RoleAssignment,
  RunResult,
  Runner,
} from "../../runners/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { AgentStepDeps, ReadingLook, ReadingRefusal, RoleSettings } from "./ports.js";
import type { RunWatch, Watched } from "./runWatch.js";

/** What a turn runs with. Everything is decided by the host before the model is called. */
export interface TurnInput {
  readonly jobId: string;
  readonly threadKey: string;
  /** Repository slug, for budgets and breakers. */
  readonly repo: string;
  /** The repository itself, for work on an issue: its thread key does not name one. */
  readonly repository?: RepoRef;
  readonly role: string;
  readonly profile: CapabilityProfile;
  readonly settings: RoleSettings;
  /** Whose turns the role's earlier rounds used, oldest first, for rotation. See `turns.ts`. */
  readonly turns: readonly string[];
  /**
   * True only when the pull request is not from a fork and its author is on
   * the allowlist. Anything else keeps runners that read configuration from
   * the checkout away from it.
   */
  readonly repoConfigTrusted: boolean;
  /** Runners kept from the turn for independence, failover and repair turns included. See `barsFor`. */
  readonly bars: readonly Bar[];
  /** Called before the job goes back to waiting for a pause only a person can end. */
  readonly onHeld?: (held: readonly BreakerRecord[]) => Promise<void>;
  /** Called before the job goes back to waiting for the cleanup of `count` checkouts. */
  readonly onCheckoutsLeft?: (count: number) => Promise<void>;
  /** The job's look at what its agents may read, shared by all its turns. Absent: a look of this ticket's own. */
  readonly look?: ReadingLook;
  /** When the job was made: the longer it waits for a free account, the less often it looks. */
  readonly queuedAt?: Date;
  readonly now: Date;
  readonly log: Logger;
}

/**
 * Every agent of the role is paused, at a limit or out of budget. The other
 * pauses (a busy account, checkouts to clean up, a run that was stopped) say
 * nothing about the agents and are not this error.
 */
export class NoAgentNowError extends RunnersPausedError {}

/**
 * How many checkouts one pull request may leave on a machine. Each one is a
 * whole copy of the repository, and every later run would add another.
 */
export const MAX_LEFT_CHECKOUTS = 3;

/** The first and the last time between two looks at an account without a free place. */
const BUSY_LOOK_MS = { first: 30_000, last: 10 * 60_000 } as const;

/**
 * When a job looks again for a free place. Pure.
 *
 * It waits a tenth of the time it has waited already, so that a short run is
 * followed at once and a day of waiting stays below the default number of
 * deferrals (`jobs.max_deferrals`).
 */
export function busyRetryAt(now: Date, queuedAt: Date = now): Date {
  const tenth = (now.getTime() - queuedAt.getTime()) / 10;
  const { first, last } = BUSY_LOOK_MS;
  return new Date(now.getTime() + Math.min(Math.max(tenth, first), last));
}

/** A run that may start: its row exists and its budget is reserved. */
export interface Ticket {
  readonly runId: string;
  /** Where the run's log goes; also on the run's row. */
  readonly transcriptPath: string;
  readonly reservationId: string;
  readonly runner: Runner;
  /** Whose turn in the rotation the run uses. */
  readonly turnOf: string;
  /** The label-resolved assignment used by this turn, also used for exhaustion candidates. */
  readonly assignment: RoleAssignment;
  readonly model?: string;
  readonly effort?: string;
}

/** Why no run may start. Each is a stop that needs one notice. A budget whose policy pauses is not one. */
export type TicketRefusal =
  | { readonly kind: "halt"; readonly reason: string; readonly barred?: true }
  | { readonly kind: "reads-outside"; readonly refusal: ReadingRefusal }
  | { readonly kind: "budget"; readonly status: BudgetStatus };

/** What one run is given beyond the ticket. */
export interface TurnRun {
  readonly prompt: string;
  readonly nonce: string;
  readonly cwd: string;
  readonly scratchDir: string;
  readonly headSha: string;
  /** Ends the agent when the pull request may no longer be worked on, or with the job. */
  readonly watch: RunWatch;
  readonly onActivity: () => void;
  /** The ledger's row of the checkout `cwd` is in. */
  readonly workspaceId: string;
  /** Called when a run's process could not be ended, before anything else is done with its result. */
  readonly onProcessLeft: () => void;
  /**
   * Set to false by the caller; true as soon as a model may have started in
   * one of the runs. A run that threw counts as one that may have.
   */
  readonly evidence?: { mayHaveStarted: boolean };
}

type TurnDeps = Pick<
  AgentStepDeps,
  | "breakers"
  | "runners"
  | "runnerAuth"
  | "accountOf"
  | "leftCheckouts"
  | "readingLook"
  | "runs"
  | "budget"
  | "agents"
  | "onExhaustion"
  | "hostName"
  | "transcriptFor"
  | "trustedLabels"
>;

/**
 * Chooses a runner, records the run and reserves its budget.
 *
 * Invariants:
 * - A paused role is "not now": it throws `RunnersPausedError`, so the job
 *   is re-queued without spending an attempt. When no pause ends by itself
 *   (none has an end, or the time of its probe went by), `onHeld` is called
 *   first, so somebody is told.
 * - An agent whose account has no free place does not run. The job waits
 *   (`AccountBusyError`, no attempt spent, nobody told: the place becomes free
 *   by itself), or, where the operator chose it, the failover agent runs. It
 *   is never a reason to let the author of a change review it.
 * - While `MAX_LEFT_CHECKOUTS` checkouts of the pull request could not be
 *   removed from this machine, no run starts: `onCheckoutsLeft` is called and
 *   the job waits (`CheckoutsLeftError`, no attempt spent).
 * - Whether an agent that may read outside its checkout may work here is asked
 *   by every job, before anything is recorded, reserved or started: a private
 *   repository can become public. When it may not, no other agent is tried
 *   and the refusal is returned.
 * - The run's row is written before the reservation and before anything is
 *   started; a refused reservation ends the row again.
 * - Nothing is reserved when a budget would be exceeded. The exhaustion
 *   policy then decides: a pause makes this job wait like any other pause,
 *   without a notice; a failover takes the next runner; only a stop is
 *   returned as a refusal. This goes on for as many refusals as there are runners.
 */
export async function openTicket(
  deps: TurnDeps,
  input: TurnInput,
): Promise<Ticket | TicketRefusal> {
  const { role, threadKey, repo, look = deps.readingLook() } = input;
  const at = input.repository === undefined ? {} : { repository: input.repository };
  const left = await deps.leftCheckouts(threadKey);
  if (left >= MAX_LEFT_CHECKOUTS) {
    input.log.event("assignment.checkouts-left", { role, count: left });
    await input.onCheckoutsLeft?.(left);
    throw new CheckoutsLeftError(
      `${String(left)} checkouts of the pull request could not be removed yet`,
      busyRetryAt(input.now, input.queuedAt),
    );
  }
  /** Agents found without a free place in this call. */
  const busy: string[] = [];
  let refusals = 0;
  for (;;) {
    const { decision, assignment } = await decide(deps, input, busy);
    if (decision.kind === "halt") return decision;
    const runner = deps.runners.get(decision.runnerId);
    if (runner === undefined) {
      return {
        kind: "halt",
        reason: `Runner ${decision.runnerId} is assigned but not configured.`,
      };
    }
    const { profile } = input;
    const refusal = await look({ threadKey, ...at, role, profile, runner: runner.id });
    if (refusal !== null) {
      input.log.event("assignment.reads-outside", { role, runner: runner.id, refusal });
      return { kind: "reads-outside", refusal };
    }
    // The row stores the model and the effort this run uses. Null effort: nobody
    // named one. An older row, from before the column, is null too and shows nothing.
    const model = decision.model ?? runner.defaults.model;
    const effort = decision.effort ?? runner.defaults.effort ?? null;
    const transcriptPath = deps.transcriptFor({ threadKey, role });
    const run: NewAgentRun = {
      ...{ jobId: input.jobId, threadKey, role, runner: runner.id, model: model ?? null, effort },
      ...{ host: deps.hostName, resultPath: null, transcriptPath },
    };
    const account = deps.accountOf(runner.id);
    const row =
      account === null ? await deps.runs.start(run) : await deps.runs.startWithin(run, account);
    if (row === null) {
      busy.push(runner.id);
      const name = account?.account ?? "";
      input.log.event("assignment.account-busy", { role, runner: runner.id, account: name });
      if (account?.whenBusy === "failover") continue;
      throw accountBusy(input, busy);
    }
    const reserved = await deps.budget.reserve(
      { runId: row.id, threadKey, repo, runner: runner.id },
      input.settings.estimate,
    );
    if (!reserved.ok) {
      await deps.runs.finish(row.id, { state: "exited", exitCode: null, failure: "budget" });
      const { status } = reserved;
      const subject = { threadKey, ...at, role, runner: runner.id, assignment };
      if (!(await deps.onExhaustion({ kind: "budget", status }, subject))) {
        return { kind: "budget", status };
      }
      refusals += 1;
      if (refusals <= deps.runners.ids().length) continue;
      throw new NoAgentNowError("no runner for the role has budget left");
    }
    return {
      runId: row.id,
      transcriptPath,
      reservationId: reserved.reservation.id,
      runner,
      turnOf: decision.turnOf,
      assignment,
      ...(model === undefined ? {} : { model }),
      ...(decision.effort === undefined ? {} : { effort: decision.effort }),
    };
  }
}

function accountBusy(input: TurnInput, busy: readonly string[]): AccountBusyError {
  return new AccountBusyError(
    `the sign-in of ${busy.join(", ")} is in use by other runs`,
    busyRetryAt(input.now, input.queuedAt),
  );
}

/** Which agent runs, with the agents in `busy` passed over. Throws when none can run now. */
async function decide(
  deps: TurnDeps,
  input: TurnInput,
  busy: readonly string[],
): Promise<{
  readonly decision: Exclude<AssignmentDecision, { kind: "paused" }>;
  readonly assignment: RoleAssignment;
}> {
  const { role, threadKey, repo } = input;
  const wanted = wantedLabels(input.settings.assignment);
  let labels: readonly string[] | null = null;
  if (wanted.length > 0) {
    try {
      labels = (await deps.trustedLabels?.(input.threadKey, input.role, wanted)) ?? null;
    } catch {
      labels = null;
    }
  }
  const choice = await chooseFromStore(deps.breakers, { threadKey, repo }, input.now, {
    assignment: input.settings.assignment,
    turns: input.turns,
    bars: input.bars,
    enforcement: enforcementTable(deps.runners, input.profile),
    requiresTrustedRepoConfig: trustedRepoConfigTable(
      deps.runners,
      (id) => deps.runnerAuth(id).mode,
    ),
    repoConfigTrusted: input.repoConfigTrusted,
    busy,
    labels,
  });
  const { decision } = choice;
  const assignment = choice.assignment;
  // The place of a busy agent becomes free by itself, so an agent that is kept away does not stand in for it.
  if (decision.kind !== "run" && busy.length > 0) throw accountBusy(input, busy);
  if (decision.kind === "run" && decision.waived !== undefined) {
    const { runnerId: runner, waived: setting } = decision;
    input.log.event("assignment.same-agent", { role, runner, setting });
  }
  const logged = loggedChoice(role, choice);
  input.log.event(logged.event, logged.fields);
  if (decision.kind === "paused") {
    const { held, retryAt } = decision;
    // A time that has passed and still pauses is a probe nobody made: it does not end by itself.
    const ends = retryAt !== undefined && retryAt > input.now;
    if (held !== undefined && !ends) await input.onHeld?.(held);
    // A budget of the operator opens again by itself, however long that takes.
    const untilReset =
      ends && held?.some(({ reason, until }) => reason === BUDGET_PAUSE && until !== null) === true;
    throw new NoAgentNowError(decision.reason, retryAt, { untilReset });
  }
  return { decision, assignment };
}

/**
 * Runs one ticket and settles its budget.
 *
 * Invariants:
 * - The reservation is settled with the run's usage whatever the run's
 *   result, or released when nothing ran. A settle that reports the usage
 *   was not recorded is a fault and fails the job: spend is never silently
 *   lost.
 * - The result of a run that was stopped is thrown away, after its usage was
 *   settled, by throwing what stopped it.
 * - The agent gets a mandatory result nonce and no code-host credential.
 * - Whoever gives the checkout back learns of a process that stayed in it,
 *   also when the turn then ends with an error.
 */
export async function runTicket(
  deps: TurnDeps,
  input: TurnInput,
  ticket: Ticket,
  run: TurnRun,
): Promise<RunResult> {
  const { settings } = input;
  let ended: Watched<{ readonly result: RunResult; readonly signal: AbortSignal }>;
  try {
    ended = await run.watch(async (signal) => ({
      result: await deps.agents.run(ticket.runner, {
        runId: ticket.runId,
        jobId: input.jobId,
        threadKey: input.threadKey,
        role: input.role,
        profile: input.profile,
        cwd: run.cwd,
        workspaceId: run.workspaceId,
        prompt: run.prompt,
        auth: deps.runnerAuth(ticket.runner.id),
        timeoutMs: settings.timeoutMs,
        scratchDir: run.scratchDir,
        transcriptPath: ticket.transcriptPath,
        headSha: run.headSha,
        resultNonce: run.nonce,
        onActivity: run.onActivity,
        onProcessLeft: run.onProcessLeft,
        signal,
        ...(settings.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: settings.idleTimeoutMs }),
        ...(ticket.model === undefined ? {} : { model: ticket.model }),
        ...(ticket.effort === undefined ? {} : { effort: ticket.effort }),
      }),
      signal,
    }));
  } catch (error) {
    await deps.budget.release(ticket.reservationId);
    throw error;
  }
  const { value, stopped } = ended;
  const { result, signal } = value;
  if (result.processLeft === true) run.onProcessLeft();
  if (!(await deps.budget.settle(ticket.reservationId, result.usage))) {
    input.log.event("budget.settle.unrecorded", { run: ticket.runId, runner: ticket.runner.id });
    throw new Error("the usage of an agent run could not be recorded");
  }
  if (stopped !== null) throw stopped;
  // Cut short from outside: the worker stops, or lost the job. The agent gave no answer to judge.
  if (!result.ok) signal.throwIfAborted();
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
 * - A run that was interrupted because the worker stops throws the reason. The
 *   worker gives the job back and its attempt does not count.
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
    const { evidence = { mayHaveStarted: true } } = run;
    const before = evidence.mayHaveStarted;
    evidence.mayHaveStarted = true;
    const result = await runTicket(deps, input, ticket, run);
    if (result.neverStarted === true) evidence.mayHaveStarted = before;
    const failure = result.failure;
    const event = result.ok
      ? null
      : exhaustionEventFor(ticket.runner.id, failure, ticket.runner.local);
    if (event !== null) {
      const { threadKey, role } = input;
      await deps.onExhaustion(event, {
        threadKey,
        ...(input.repository === undefined ? {} : { repository: input.repository }),
        role,
        runner: ticket.runner.id,
        assignment: ticket.assignment,
      });
      ticket = undefined;
      continue;
    }
    if (!result.ok && (failure.class === "capacity" || failure.class === "launch")) {
      throw new TransientError(`the agent could not run (${failure.class})`);
    }
    return { kind: "ran", ticket, result, started };
  }
  throw new NoAgentNowError("every runner for the role reported exhaustion");
}
