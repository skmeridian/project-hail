import type { Readable } from "../types.js";

/**
 * Results that other modules compute and the gate only reads. Each is bound
 * to the commit it was computed for: the gate treats a result for any other
 * commit as not available, so a stale answer can never open it.
 */

/** The checks module's verdict for one head. */
export interface ChecksInput {
  /** The commit the verdict is for. */
  readonly head: string;
  /**
   * `green`: every required check succeeded. `pending`: some are still
   * running. `red`: one failed. `missing`: a required check never reported,
   * which is not success. `unreadable`: could not be determined.
   */
  readonly verdict: "green" | "pending" | "red" | "missing" | "unreadable";
}

/** The outcome of one security scan (secrets, vulnerabilities) for one head. */
export interface ScanInput {
  readonly head: string;
  /** `clean`: within policy. `blocked`: policy forbids merging. `unreadable`: the scan failed or timed out. */
  readonly outcome: "clean" | "blocked" | "unreadable";
}

/** The budget module's decision for this thread. */
export interface BudgetInput {
  /** True when a budget that covers this thread is exhausted and its policy says stop. */
  readonly stopped: boolean;
}

/** Everything the gate reads besides the snapshot. */
export interface GateInputs {
  readonly checks: ChecksInput;
  readonly secrets: ScanInput;
  readonly vulnerabilities: ScanInput;
  readonly budget: BudgetInput;
  /**
   * True when a trusted instruction (a command, a new `Spec:` line) is newer
   * than the review verdict, or fix work is still queued for this thread.
   * Merging then would skip work a human asked for.
   */
  readonly pendingInstruction: Readable<boolean>;
  /**
   * The wait already on record for this thread and head, from the wait
   * store: which blocker reason it is waiting on and since when. Null or
   * absent: nothing is waiting yet, and a wait that starts now is measured
   * from the snapshot.
   */
  readonly waitingSince?: { readonly reason: string; readonly since: Date } | null;
}

/** Gate settings. Every option can only make the gate stricter than its default. */
export interface GateConfig {
  /** True: a head that lacks base commits is updated before merging. Default false. */
  readonly requireUpToDate: boolean;
  /**
   * Who brings a head that is behind its base up to date, when that is
   * required. `merge-base` (the default): the host merges the base in.
   * `require-human` and `never`: a person must.
   */
  readonly sync?: "merge-base" | "require-human" | "never";
  /** True: a red required check goes back to the fixer instead of stopping with a notice. */
  readonly fixOnRedChecks: boolean;
  /**
   * Predicates whose unreadable inputs are treated more strictly than their
   * default, by predicate id. A value looser than the default is ignored.
   */
  readonly unreadable?: Readonly<Record<string, "refuse" | "wait">>;
  /**
   * True when an external reviewer chain is configured for the repository.
   * This, and never the absence of a verdict, decides whether an external
   * approval is needed. Default false.
   */
  readonly externalReviewRequired?: boolean;
  /** How long a `park` may last before it becomes a refusal with a notice. Default {@link DEFAULT_PARK_EXPIRY_MS}. */
  readonly parkExpiryMs?: number;
  /** How long a `wait` may be repeated before it becomes a refusal with a notice. Default {@link DEFAULT_WAIT_EXPIRY_MS}. */
  readonly waitExpiryMs?: number;
}

/** Default limit of a `park`: one day. */
export const DEFAULT_PARK_EXPIRY_MS = 24 * 60 * 60_000;
/** Default limit of a repeated `wait`: one hour. */
export const DEFAULT_WAIT_EXPIRY_MS = 60 * 60_000;

/** Default gate settings. */
export const DEFAULT_GATE_CONFIG: GateConfig = { requireUpToDate: false, fixOnRedChecks: true };

/** What a gate predicate is evaluated with: settings and the other modules' results. */
export interface GateContext {
  readonly config: GateConfig;
  readonly inputs: GateInputs;
}
