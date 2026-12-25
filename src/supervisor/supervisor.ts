import type { SpawnedProcess } from "../runners/types.js";
import type { GenerationEvent } from "./generation.js";
import type { OperatorNotice, SupervisorDeps, SupervisorOptions } from "./launch.js";
import { drainOverdue, isSilent, silentForMs } from "./liveness.js";
import { adoptGenerations, applyEvent, errorName, exitPatch, hasEnded, manage } from "./managed.js";
import type { Managed } from "./managed.js";
import type { GenerationPatch, ReloadCompletion } from "./store.js";
import type { ReloadDemand, ReloadTrigger } from "./triggers.js";
import { pause, restartDelay } from "./wait.js";

type Asked = readonly (readonly [ReloadTrigger, ReloadDemand])[];

/** What {@link Supervisor.snapshot} returns: generation ids by role. */
export interface SupervisorSnapshot {
  readonly live: string | null;
  readonly draining: readonly string[];
}

/**
 * Owns the worker process on a long-lived host and replaces it without
 * interrupting work. A new generation is started beside the old one and
 * becomes live only after its health probe passed; only then is the old one
 * told, through its generation row, to stop claiming. The supervisor never
 * kills a generation that is live or draining during a reload: the old worker
 * finishes its jobs and its agents and exits by itself. A generation that
 * fails its probe is stopped and the old one keeps working.
 *
 * The probe is not the last word on health. A live generation that stops
 * heartbeating is replaced the same way a reload replaces it, and a
 * generation that drains past the drain deadline ends in one operator
 * notice (and is killed only if that is configured).
 *
 * The object is a thin shell: what a generation may do next is decided by the
 * pure state machine, and everything durable is in the generation store, so a
 * restarted supervisor picks up from the rows (see {@link Supervisor.start}).
 */
export class Supervisor {
  private live: Managed | null = null;
  private draining: Managed[] = [];
  private failures = 0;
  private nextStartAt = 0;
  private silentFailures = 0;
  private silentRetryAt = 0;
  private wake: (() => void) | null = null;

  constructor(
    private readonly deps: SupervisorDeps,
    private readonly options: SupervisorOptions,
  ) {}

  /** Which generations this supervisor currently holds. */
  snapshot(): SupervisorSnapshot {
    return { live: this.live?.id ?? null, draining: this.draining.map((m) => m.id) };
  }

  /**
   * Runs until `signal` aborts, then drains. A failed poll (the database was
   * unreachable) is logged and retried; it never takes the supervisor down,
   * and the workers keep running either way.
   */
  async run(signal: AbortSignal): Promise<void> {
    await this.start(signal);
    while (!signal.aborted) {
      await pause(this.deps.clock, this.options.pollMs, { until: this.woken(), signal });
      if (signal.aborted) break;
      try {
        await this.step(signal);
      } catch (err) {
        this.deps.log.event("supervisor.step.failed", { error: errorName(err) });
      }
    }
    await this.stop();
  }

  /**
   * Takes over whatever a previous supervisor process left behind, then
   * brings up a fresh generation. A worker still running stays live until the
   * new generation is healthy, so restarting the supervisor is itself a reload.
   */
  async start(signal?: AbortSignal): Promise<void> {
    const adopted = await adoptGenerations(this.deps, this.options.supervisor, this.options.host);
    this.live = adopted.live;
    this.draining = adopted.draining;
    this.deps.log.event("supervisor.started", {
      supervisor: this.options.supervisor,
      adopted_live: this.live?.id ?? null,
      adopted_draining: this.draining.length,
    });
    await this.rollOut(await this.ask(), signal);
  }

  /** One round: account for exits, then restart or reload if called for. */
  async step(signal?: AbortSignal): Promise<void> {
    await this.reap();
    for (const old of this.draining) {
      if (old.state === "live") await this.move(old, "drain-requested");
    }
    await this.overdue();
    if (this.live === null) {
      if (this.deps.clock.now().getTime() >= this.nextStartAt) {
        await this.rollOut(await this.ask(), signal);
      }
      return;
    }
    const asked = await this.ask();
    if (asked.length > 0) await this.rollOut(asked, signal);
    else await this.replaceSilent(signal);
  }

  /**
   * Replaces a live generation that stopped heartbeating. The replacement is
   * an ordinary roll-out: the silent worker stays live until the new one is
   * healthy and is then told to drain, never killed here. If the new one is
   * rejected, the next attempt waits for the restart delay.
   */
  private async replaceSilent(signal?: AbortSignal): Promise<void> {
    const live = this.live;
    if (live === null || this.deps.clock.now().getTime() < this.silentRetryAt) return;
    const row = await this.deps.generations.get(live.id);
    const now = this.deps.clock.now();
    if (row === null || !isSilent(row, now, this.options.heartbeatTimeoutMs)) return;
    this.deps.log.event("supervisor.generation.unresponsive", {
      generation: live.id,
      silent_ms: silentForMs(row, now),
    });
    await this.rollOut([], signal);
    if (this.live !== live) {
      this.silentFailures = 0;
      return;
    }
    this.silentFailures += 1;
    const { restartBaseMs, restartMaxMs } = this.options;
    this.silentRetryAt =
      this.deps.clock.now().getTime() +
      restartDelay(this.silentFailures, restartBaseMs, restartMaxMs);
  }

  /**
   * Acts on generations that drained past the drain deadline: one log event
   * and one operator notice each. Only with `killAfterDrainDeadline`, and
   * only for a worker this supervisor started, is the worker also killed.
   */
  private async overdue(): Promise<void> {
    for (const old of [...this.draining]) {
      if (old.overdue || old.state !== "draining" || this.ended(old)) continue;
      const row = await this.deps.generations.get(old.id);
      const now = this.deps.clock.now();
      if (row === null || !drainOverdue(row, now, this.options.drainDeadlineMs)) continue;
      // Set first: a failed notice or kill must not produce a second notice.
      old.overdue = true;
      const kill = this.options.killAfterDrainDeadline === true && old.process !== null;
      this.deps.log.event("supervisor.generation.drain-overdue", {
        generation: old.id,
        draining_ms: now.getTime() - row.stateChangedAt.getTime(),
        killed: kill,
      });
      await this.notify({
        kind: "drain-overdue",
        supervisor: this.options.supervisor,
        generationId: old.id,
        version: old.version,
        reason: kill
          ? "the worker was still draining when the drain deadline passed and was stopped"
          : "the worker is still draining after the drain deadline; it was left running",
        liveGenerationId: this.live?.id ?? null,
      });
      if (!kill || old.process === null) continue;
      await old.process.kill();
      old.exit = await old.process.exited;
      this.draining = this.draining.filter((m) => m !== old);
      await this.move(old, "process-exited", {
        ...exitPatch(old.exit),
        reason: "killed: the drain deadline passed",
      });
      this.deps.log.event("supervisor.generation.killed", { generation: old.id });
    }
  }

  private async notify(notice: OperatorNotice): Promise<void> {
    await this.deps.notifier.notify(notice).catch((err: unknown) => {
      this.deps.log.event("supervisor.notice.failed", { error: errorName(err) });
    });
  }

  /**
   * Tells every generation to drain and waits for the workers to finish and
   * exit. Workers are killed only if `stopTimeoutMs` is configured and
   * passes; an adopted worker is never killed by process id.
   */
  async stop(): Promise<void> {
    if (this.live !== null) {
      const live = this.live;
      this.live = null;
      this.draining.push(live);
      await this.move(live, "drain-requested", { reason: "the supervisor is stopping" });
    }
    this.deps.log.event("supervisor.stopping", { generations: this.draining.length });
    const limit = this.options.stopTimeoutMs;
    const deadline = limit === undefined ? null : this.deps.clock.now().getTime() + limit;
    for (;;) {
      await this.reap();
      await this.overdue();
      if (this.draining.length === 0) break;
      if (deadline !== null && this.deps.clock.now().getTime() >= deadline) {
        await this.abandon();
        break;
      }
      await pause(this.deps.clock, this.options.pollMs, { until: this.woken() });
    }
    for (const trigger of this.deps.triggers) trigger.close?.();
    this.deps.log.event("supervisor.stopped", { supervisor: this.options.supervisor });
  }

  /** Starts a generation, probes it, and promotes or rejects it. */
  private async rollOut(asked: Asked, signal?: AbortSignal): Promise<void> {
    let version: string;
    try {
      version = await this.deps.version();
    } catch {
      this.deps.log.event("supervisor.reload.failed", { reason: "version-unreadable" });
      await this.settle(asked, {
        outcome: "rejected",
        generationId: null,
        detail: "the build version could not be read",
      });
      this.noteFailure();
      return;
    }
    const record = await this.deps.generations.create({
      supervisor: this.options.supervisor,
      host: this.options.host,
      version,
    });
    this.deps.log.event("supervisor.generation.starting", {
      generation: record.id,
      version,
      triggers: asked.map(([, demand]) => demand.source),
    });
    const child = this.deps.processes.spawn(this.deps.launcher(record));
    const candidate = manage(record, child);
    void child.exited.then((exit) => {
      candidate.exit = exit;
      this.wake?.();
    });
    const output = this.deps.output;
    if (output !== undefined) {
      child.onStdoutLine((line) => output(line, "stdout", record.id));
      child.onStderrLine((line) => output(line, "stderr", record.id));
    }

    let failure: string | null;
    try {
      failure = await this.prove(candidate, child, signal);
    } catch (err) {
      // The candidate must not outlive a failed roll-out as an untracked process.
      await child.kill();
      await this.reject(candidate, asked, "the supervisor could not record the generation", false);
      throw err;
    }
    if (failure !== null) {
      await child.kill();
      await this.reject(candidate, asked, failure, signal?.aborted !== true);
      return;
    }

    const previous = this.live;
    this.live = candidate;
    this.failures = 0;
    this.deps.log.event("supervisor.generation.live", {
      generation: candidate.id,
      version,
      previous: previous?.id ?? null,
    });
    if (previous !== null) {
      this.draining.push(previous);
      await this.move(previous, "drain-requested", {
        reason: `replaced by generation ${candidate.id}`,
      });
      this.deps.log.event("supervisor.generation.draining", { generation: previous.id });
    }
    await this.settle(asked, { outcome: "promoted", generationId: candidate.id, detail: null });
  }

  /** Takes a candidate from `starting` to `live`. @returns null on success, else why not. */
  private async prove(
    candidate: Managed,
    child: SpawnedProcess,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (child.pid === undefined) {
      await child.exited;
      return "the worker could not be started";
    }
    if (!(await this.move(candidate, "spawned", { pid: child.pid }))) {
      return "the generation record changed while starting";
    }
    const target = { generationId: candidate.id, exited: child.exited };
    const result = await this.deps.probe
      .probe(signal === undefined ? target : { ...target, signal })
      .catch(() => ({ ok: false, reason: "the health probe could not run" }) as const);
    if (!result.ok) return result.reason;
    if (candidate.exit !== null) return "the worker exited right after its health probe";
    if (!(await this.move(candidate, "probe-passed"))) {
      return "the generation record changed during the health probe";
    }
    return null;
  }

  private async reject(
    candidate: Managed,
    asked: Asked,
    reason: string,
    notify: boolean,
  ): Promise<void> {
    const event: GenerationEvent =
      candidate.exit !== null && candidate.pid !== null
        ? "process-exited"
        : candidate.state === "starting"
          ? "launch-failed"
          : "probe-failed";
    const code = candidate.exit?.exitCode;
    await this.move(
      candidate,
      event,
      typeof code === "number" ? { reason, exitCode: code } : { reason },
    ).catch(() => false);
    const liveGenerationId = this.live?.id ?? null;
    this.deps.log.event("supervisor.generation.rejected", {
      generation: candidate.id,
      version: candidate.version,
      reason,
      live: liveGenerationId,
    });
    if (notify) {
      await this.notify({
        kind: "generation-rejected",
        supervisor: this.options.supervisor,
        generationId: candidate.id,
        version: candidate.version,
        reason,
        liveGenerationId,
      });
    }
    await this.settle(asked, { outcome: "rejected", generationId: candidate.id, detail: reason });
    this.noteFailure();
  }

  /** Records the generations whose processes have ended. */
  private async reap(): Promise<void> {
    for (const old of [...this.draining]) {
      if (!this.ended(old)) continue;
      this.draining = this.draining.filter((m) => m !== old);
      await this.move(old, "process-exited", exitPatch(old.exit));
      this.deps.log.event("supervisor.generation.exited", {
        generation: old.id,
        exit_code: old.exit?.exitCode ?? null,
      });
    }
    const live = this.live;
    if (live !== null && this.ended(live)) {
      this.live = null;
      await this.move(live, "process-exited", {
        ...exitPatch(live.exit),
        reason: "exited without being asked to",
      });
      this.deps.log.event("supervisor.generation.crashed", {
        generation: live.id,
        exit_code: live.exit?.exitCode ?? null,
      });
      this.noteFailure();
    }
  }

  /** Stop timeout passed: kill the workers this supervisor started, leave adopted ones. */
  private async abandon(): Promise<void> {
    for (const old of this.draining) {
      if (old.process === null) {
        this.deps.log.event("supervisor.generation.left-running", { generation: old.id });
        continue;
      }
      await old.process.kill();
      old.exit = await old.process.exited;
      await this.move(old, "process-exited", {
        ...exitPatch(old.exit),
        reason: "killed: the supervisor's stop timeout passed",
      });
      this.deps.log.event("supervisor.generation.killed", { generation: old.id });
    }
    this.draining = [];
  }

  private ended(m: Managed): boolean {
    return hasEnded(this.deps, m);
  }

  private move(m: Managed, event: GenerationEvent, patch?: GenerationPatch): Promise<boolean> {
    return applyEvent(this.deps, m, event, patch);
  }

  private async ask(): Promise<Asked> {
    const asked: (readonly [ReloadTrigger, ReloadDemand])[] = [];
    for (const trigger of this.deps.triggers) {
      try {
        const demand = await trigger.poll();
        if (demand !== null) asked.push([trigger, demand]);
      } catch (err) {
        this.deps.log.event("supervisor.trigger.failed", {
          trigger: trigger.id,
          error: errorName(err),
        });
      }
    }
    return asked;
  }

  private async settle(asked: Asked, completion: ReloadCompletion): Promise<void> {
    for (const [trigger, demand] of asked) {
      try {
        await trigger.settle?.(demand, completion);
      } catch (err) {
        this.deps.log.event("supervisor.trigger.failed", {
          trigger: trigger.id,
          error: errorName(err),
        });
      }
    }
  }

  /** With nothing live, schedule the next attempt; with a live generation, wait for a new demand. */
  private noteFailure(): void {
    if (this.live !== null) return;
    this.failures += 1;
    const { restartBaseMs, restartMaxMs } = this.options;
    this.nextStartAt =
      this.deps.clock.now().getTime() + restartDelay(this.failures, restartBaseMs, restartMaxMs);
  }

  /** Settles when a supervised process exits, so waits end early. */
  private woken(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve;
    });
  }
}
