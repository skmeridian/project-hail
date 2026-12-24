/**
 * The life of one worker generation, as a pure state machine. A generation is
 * one worker process started by the supervisor from one build.
 *
 *   starting -> probing -> live -> draining -> exited
 *       \          \
 *        +----------+-> rejected
 *
 * Nothing here does IO: the supervisor shell and both stores ask this module
 * whether a move is legal, so an illegal state can never be persisted.
 */

/** Every state a generation can be in, in lifecycle order. */
export const GENERATION_STATES = [
  "starting",
  "probing",
  "live",
  "draining",
  "exited",
  "rejected",
] as const;

/**
 * State of a worker generation.
 *
 * - `starting`: recorded, process not yet confirmed started.
 * - `probing`: running, being health-checked; it claims no jobs.
 * - `live`: healthy; the one generation that claims jobs.
 * - `draining`: told to stop claiming; finishes its in-flight jobs, then exits by itself.
 * - `exited`: a generation that was live has ended. Terminal.
 * - `rejected`: a generation that never became live (launch or health failure). Terminal.
 */
export type GenerationState = (typeof GENERATION_STATES)[number];

/** Everything that can happen to a generation. */
export const GENERATION_EVENTS = [
  "spawned",
  "launch-failed",
  "probe-passed",
  "probe-failed",
  "drain-requested",
  "process-exited",
] as const;

/** An event in the life of a generation. */
export type GenerationEvent = (typeof GENERATION_EVENTS)[number];

const TABLE: Readonly<
  Record<GenerationState, Partial<Readonly<Record<GenerationEvent, GenerationState>>>>
> = {
  starting: { spawned: "probing", "launch-failed": "rejected", "process-exited": "rejected" },
  probing: { "probe-passed": "live", "probe-failed": "rejected", "process-exited": "rejected" },
  live: { "drain-requested": "draining", "process-exited": "exited" },
  draining: { "process-exited": "exited" },
  exited: {},
  rejected: {},
};

/**
 * The state an event leads to, or null when the event is not allowed in that
 * state. Only `probe-passed` reaches `live`: a generation never becomes live
 * through silence, a timeout or an exit code.
 */
export function nextState(state: GenerationState, event: GenerationEvent): GenerationState | null {
  return TABLE[state][event] ?? null;
}

/** True for states a generation never leaves. */
export function isTerminal(state: GenerationState): boolean {
  return state === "exited" || state === "rejected";
}

/** True when some event moves a generation directly from `from` to `to`. */
export function isLegalMove(from: GenerationState, to: GenerationState): boolean {
  return Object.values(TABLE[from]).includes(to);
}

/** Type guard for values read from a store or the network. */
export function isGenerationState(value: unknown): value is GenerationState {
  return typeof value === "string" && (GENERATION_STATES as readonly string[]).includes(value);
}

/**
 * What a worker should do about claiming jobs.
 *
 * - `claim`: claim as usual.
 * - `hold`: claim nothing on this poll, keep polling.
 * - `drain`: stop claiming for good, let in-flight jobs finish, then exit.
 */
export type ClaimDirective = "claim" | "hold" | "drain";

/**
 * Maps a generation's stored state to what its worker may do. Only `live`
 * claims. A generation whose row is gone or terminal drains, so a worker the
 * supervisor no longer accounts for cannot keep taking work.
 */
export function directiveFor(state: GenerationState | null): ClaimDirective {
  switch (state) {
    case "live":
      return "claim";
    case "starting":
    case "probing":
      return "hold";
    case "draining":
    case "exited":
    case "rejected":
    case null:
      return "drain";
  }
}
