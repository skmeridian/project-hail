import type { Logger } from "../core/types.js";
import type { ProcessExit, ProcessHost, SpawnedProcess } from "../runners/types.js";
import { nextState } from "./generation.js";
import type { GenerationEvent, GenerationState } from "./generation.js";
import type { GenerationPatch, GenerationRecord, GenerationStore } from "./store.js";

/** A generation a supervisor is responsible for, with the process handle when it has one. */
export interface Managed {
  readonly id: string;
  readonly version: string;
  /** The state as last written or read; the store is the authority. */
  state: GenerationState;
  readonly pid: number | null;
  /** Null for a generation adopted from a previous supervisor process. */
  process: SpawnedProcess | null;
  exit: ProcessExit | null;
  /** True once the drain deadline was acted on, so the operator is told once. */
  overdue: boolean;
}

/** What the helpers here need from the supervisor's dependencies. */
export interface ManagedDeps {
  readonly generations: GenerationStore;
  readonly processes: ProcessHost;
  readonly log: Logger;
}

const ACTIVE: readonly GenerationState[] = ["starting", "probing", "live", "draining"];

/** Starts tracking a stored generation. */
export function manage(row: GenerationRecord, process: SpawnedProcess | null): Managed {
  const pid = process === null ? row.pid : (process.pid ?? null);
  return {
    id: row.id,
    version: row.version,
    state: row.state,
    pid,
    process,
    exit: null,
    overdue: false,
  };
}

/** The exit code as a patch, when the process reported one. */
export function exitPatch(exit: ProcessExit | null): GenerationPatch {
  const code = exit?.exitCode;
  return typeof code === "number" ? { exitCode: code } : {};
}

/** The class of an error, for logs. Messages are not logged: they can carry connection details. */
export function errorName(err: unknown): string {
  return err instanceof Error ? err.name : "unknown";
}

/**
 * True when the generation's process is gone. A process this supervisor
 * started is gone when its handle says so; an adopted one when its pid no
 * longer exists on this host.
 */
export function hasEnded(deps: ManagedDeps, m: Managed): boolean {
  if (m.process !== null) return m.exit !== null;
  return m.pid === null || !deps.processes.isAlive(m.pid);
}

/**
 * Applies one state-machine event to a generation through the store. The
 * write is a compare-and-set on the state this supervisor believes; when the
 * row holds something else the stored state wins, is adopted locally and
 * logged. @returns true when the event was applied.
 */
export async function applyEvent(
  deps: ManagedDeps,
  m: Managed,
  event: GenerationEvent,
  patch?: GenerationPatch,
): Promise<boolean> {
  const to = nextState(m.state, event);
  if (to === null) return false;
  if (await deps.generations.transition(m.id, m.state, to, patch)) {
    m.state = to;
    return true;
  }
  const stored = await deps.generations.get(m.id);
  deps.log.event("supervisor.generation.conflict", {
    generation: m.id,
    expected: m.state,
    found: stored?.state ?? null,
  });
  if (stored !== null) m.state = stored.state;
  return false;
}

/** What {@link adoptGenerations} found. */
export interface Adopted {
  readonly live: Managed | null;
  readonly draining: Managed[];
}

/**
 * Rebuilds a supervisor's view from the generation rows after a restart.
 *
 * - A worker that is still running and was live stays live, so work goes on
 *   until a fresh generation proved healthy.
 * - A running draining worker keeps draining.
 * - A generation that never became live is rejected; it holds no jobs, and
 *   its worker reads the rejection and exits by itself.
 * - A generation whose process is gone is recorded as exited.
 *
 * Nothing is killed here: a process id read from a row may have been reused.
 * Rows of another host with the same supervisor name are left alone.
 */
export async function adoptGenerations(
  deps: ManagedDeps,
  supervisor: string,
  host: string,
): Promise<Adopted> {
  let live: Managed | null = null;
  const draining: Managed[] = [];
  const rows = await deps.generations.list({ supervisor, states: ACTIVE, limit: 200 });
  for (const row of rows.reverse()) {
    if (row.host !== host) {
      deps.log.event("supervisor.adopt.foreign", { generation: row.id, host: row.host });
      continue;
    }
    const found = manage(row, null);
    if (row.state === "starting" || row.state === "probing") {
      const event = row.state === "starting" ? "launch-failed" : "probe-failed";
      await applyEvent(deps, found, event, {
        reason: "the supervisor restarted before it was live",
      });
    } else if (hasEnded(deps, found)) {
      await applyEvent(deps, found, "process-exited", {
        reason: "not running at supervisor start",
      });
    } else if (row.state === "live" && live === null) {
      live = found;
    } else {
      if (row.state === "live") await applyEvent(deps, found, "drain-requested");
      draining.push(found);
    }
    deps.log.event("supervisor.generation.adopted", {
      generation: row.id,
      was: row.state,
      now: found.state,
    });
  }
  return { live, draining };
}
