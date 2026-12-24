import type { Clock } from "../../src/core/types.js";
import { isLegalMove, isTerminal } from "../../src/supervisor/generation.js";
import type { GenerationState } from "../../src/supervisor/generation.js";
import type { HealthReport } from "../../src/supervisor/health.js";
import type {
  GenerationFilter,
  GenerationPatch,
  GenerationRecord,
  GenerationStore,
  NewGeneration,
  ReloadCompletion,
  ReloadRequest,
  ReloadRequestStore,
} from "../../src/supervisor/store.js";

/**
 * In-memory {@link GenerationStore}. It passes the same contract suite as the
 * Postgres store, so supervisor tests that use it prove the same behaviour.
 */
export class MemoryGenerationStore implements GenerationStore {
  private rows: GenerationRecord[] = [];
  private nextId = 1;
  /** When set, the next `checkIn` rejects with this error (then it is cleared). */
  failNextCheckIn: Error | null = null;

  constructor(private readonly clock: Clock) {}

  create(input: NewGeneration): Promise<GenerationRecord> {
    const now = this.clock.now();
    const row: GenerationRecord = {
      id: String(this.nextId++),
      supervisor: input.supervisor,
      host: input.host,
      version: input.version,
      state: "starting",
      pid: null,
      startedAt: now,
      stateChangedAt: now,
      heartbeatAt: null,
      health: null,
      finishedAt: null,
      exitCode: null,
      reason: null,
    };
    this.rows.push(row);
    return Promise.resolve(row);
  }

  transition(
    id: string,
    from: GenerationState,
    to: GenerationState,
    patch: GenerationPatch = {},
  ): Promise<boolean> {
    if (!isLegalMove(from, to)) {
      return Promise.reject(new Error(`a generation cannot move from ${from} to ${to}`));
    }
    const row = this.find(id);
    if (row === undefined || row.state !== from) return Promise.resolve(false);
    const now = this.clock.now();
    this.replace({
      ...row,
      state: to,
      stateChangedAt: now,
      pid: patch.pid ?? row.pid,
      exitCode: patch.exitCode ?? row.exitCode,
      reason: patch.reason ?? row.reason,
      finishedAt: isTerminal(to) ? now : row.finishedAt,
    });
    return Promise.resolve(true);
  }

  checkIn(id: string): Promise<GenerationState | null> {
    if (this.failNextCheckIn !== null) {
      const error = this.failNextCheckIn;
      this.failNextCheckIn = null;
      return Promise.reject(error);
    }
    const row = this.find(id);
    if (row === undefined) return Promise.resolve(null);
    this.replace({ ...row, heartbeatAt: this.clock.now() });
    return Promise.resolve(row.state);
  }

  reportHealth(id: string, report: HealthReport): Promise<boolean> {
    const row = this.find(id);
    if (row === undefined || (row.state !== "starting" && row.state !== "probing")) {
      return Promise.resolve(false);
    }
    this.replace({ ...row, health: report, heartbeatAt: this.clock.now() });
    return Promise.resolve(true);
  }

  get(id: string): Promise<GenerationRecord | null> {
    return Promise.resolve(this.find(id) ?? null);
  }

  list(filter: GenerationFilter = {}): Promise<GenerationRecord[]> {
    const rows = this.rows
      .filter((row) => filter.supervisor === undefined || row.supervisor === filter.supervisor)
      .filter((row) => filter.states === undefined || filter.states.includes(row.state))
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, filter.limit ?? 50);
    return Promise.resolve(rows);
  }

  pruneFinished(before: Date, limit: number): Promise<number> {
    const doomed = this.rows
      .filter((row) => row.finishedAt !== null && row.finishedAt < before)
      .slice(0, limit);
    this.rows = this.rows.filter((row) => !doomed.includes(row));
    return Promise.resolve(doomed.length);
  }

  private find(id: string): GenerationRecord | undefined {
    return this.rows.find((row) => row.id === id);
  }

  private replace(next: GenerationRecord): void {
    this.rows = this.rows.map((row) => (row.id === next.id ? next : row));
  }
}

/** In-memory {@link ReloadRequestStore}, held to the same contract suite as the Postgres one. */
export class MemoryReloadRequestStore implements ReloadRequestStore {
  private rows: ReloadRequest[] = [];
  private nextId = 1;

  constructor(private readonly clock: Clock) {}

  request(input: { supervisor: string; requestedBy: string }): Promise<ReloadRequest> {
    const row: ReloadRequest = {
      id: String(this.nextId++),
      supervisor: input.supervisor,
      requestedBy: input.requestedBy,
      requestedAt: this.clock.now(),
      completedAt: null,
      outcome: null,
      generationId: null,
      detail: null,
    };
    this.rows.push(row);
    return Promise.resolve(row);
  }

  pending(supervisor: string): Promise<ReloadRequest[]> {
    return Promise.resolve(
      this.rows.filter((row) => row.supervisor === supervisor && row.completedAt === null),
    );
  }

  complete(ids: readonly string[], completion: ReloadCompletion): Promise<number> {
    let count = 0;
    this.rows = this.rows.map((row) => {
      if (!ids.includes(row.id) || row.completedAt !== null) return row;
      count += 1;
      return { ...row, ...completion, completedAt: this.clock.now() };
    });
    return Promise.resolve(count);
  }

  get(id: string): Promise<ReloadRequest | null> {
    return Promise.resolve(this.rows.find((row) => row.id === id) ?? null);
  }

  pruneCompleted(before: Date, limit: number): Promise<number> {
    const doomed = this.rows
      .filter((row) => row.completedAt !== null && row.completedAt < before)
      .slice(0, limit);
    this.rows = this.rows.filter((row) => !doomed.includes(row));
    return Promise.resolve(doomed.length);
  }
}
