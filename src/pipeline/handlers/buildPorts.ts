/** Host-owned checkout boundary for one issue build. */
import type { RepoRef } from "../../forge/types.js";
import type { ChangeMeasure } from "../limits/sizeTypes.js";
import type { TestRun } from "../build/judgeProof.js";
import type { FixPushOutcome, PreparedCheckout, PreserveOutcome } from "./fixPorts.js";
import type { CheckRun } from "./fixPorts.js";
import type { BuiltTest } from "../types/results.js";

/** Identifies one issue build without carrying issue text into the checkout layer. */
export interface BuildCheckoutRequest {
  readonly repo: RepoRef;
  /** The issue's non-colliding thread key. Never issue text. */
  readonly threadKey: string;
  /** Full id of the default branch tip this attempt is based on. */
  readonly baseSha: string;
  readonly defaultBranch: string;
  readonly issue: number;
  readonly round: number;
  readonly jobId: string;
  readonly planDigest: string;
  readonly signal: AbortSignal;
}

/** Records the host's result for one named test on the base and built commits. */
export interface BuildTestProof {
  readonly file: string;
  readonly name: string;
  readonly base: TestRun;
  readonly head: TestRun;
}

/** The paths a commit changes against its base. */
export interface ChangedPaths {
  /** Every one of them; of a renamed file both names. */
  readonly paths: readonly string[];
  /** Those the base does not have. */
  readonly added: readonly string[];
  /** Files of the base that lost lines or are gone, by their name on the base. */
  readonly shortened: readonly string[];
}

/** Host operations over one agent checkout; publication takes only a saved result. */
export interface BuildCheckout {
  readonly cwd: string;
  readonly scratchDir: string;
  readonly workspaceId: string;
  /** Builds run in a credential-starved checkout with no remote configured. */
  prepare(signal: AbortSignal): Promise<PreparedCheckout>;
  commitLeftovers(): Promise<boolean>;
  pendingDiff(): Promise<string>;
  head(): Promise<string>;
  measure(commit: string): Promise<ChangeMeasure>;
  runChecks(commit: string, signal: AbortSignal): Promise<CheckRun>;
  /** Host policy only; nothing is sent. Publishing is the next step's job and takes only a saved result. */
  judge(commit: string): Promise<FixPushOutcome>;
  proveTests(commit: string, tests: readonly BuiltTest[]): Promise<readonly BuildTestProof[]>;
  save(commit: string): Promise<"kept" | "too-large">;
  preserve(reason: string): Promise<PreserveOutcome>;
  resume(): Promise<"applied" | "none" | "does-not-apply" | "too-large">;
  /** Applies this kept patch again after a crash. It remains available for another recovery. */
  resumeWork(id: string): Promise<boolean>;
  /** What the commit changes against the build base. Null means unreadable. */
  changed(commit: string): Promise<ChangedPaths | null>;
  /** Reads a regular, valid UTF-8 file of at most 256 KiB from the commit tree. */
  textAt(path: string, commit: string): Promise<string | null>;
  release(options?: { readonly processLeft?: boolean }): Promise<void>;
}

/** Null means the base is not in the default branch's history any more. A branch that only moved on is no reason. */
export interface BuildCheckoutPort {
  acquire(request: BuildCheckoutRequest): Promise<BuildCheckout | null>;
  /** Restores a stored result only when its base and plan still match. */
  restore(request: BuildCheckoutRequest, commit: string): Promise<BuildCheckout | null>;
}
