/**
 * What the fix handler needs beyond the shared agent-step dependencies: a
 * checkout the host can commit in, inspect and push from, and the settings
 * that decide what may leave the host.
 */
import type { PullRequest, ReviewThread } from "../../forge/types.js";
import type { Independence } from "../../runners/types.js";
import type { SecretLocator } from "../checks/failureText.js";
import type { ChangeMeasure } from "../limits/sizeTypes.js";
import type { FixClaimObservation, FixClaimPolicy } from "../protocol/claims.js";
import type { Checkout, CheckoutRequest, RoleSettings } from "./ports.js";

/**
 * What a host push did. The union is closed on purpose: the handler answers
 * every member, so a new outcome cannot be ignored by accident.
 *
 * - `pushed`: the commits left the host and the remote was read back at `head`.
 * - `would-push`: a dry run passed the diff policy; nothing left the host.
 * - `nothing-to-push`: the agent made no commit.
 * - `refused`: the host's diff policy found violations; nothing left the host.
 * - `remote-refused`: the code host did not take the commit; `refusedPush` says how that goes on.
 * - `head-moved`: someone else pushed first; nothing left the host.
 * - `unknown`: the push was sent and the remote could not be read afterwards.
 * - `tampered`: the host's git directory changed during the run; it is not used.
 */
export type FixPushOutcome =
  | { readonly kind: "pushed"; readonly head: string; readonly files: number }
  | { readonly kind: "would-push"; readonly head: string; readonly files: number }
  | { readonly kind: "nothing-to-push"; readonly head: string }
  | {
      readonly kind: "refused";
      readonly violations: readonly {
        readonly rule: string;
        readonly action: "refuse" | "needs-human";
        /** For a changed file that is, or may be, a helper of the tests. The paths are untrusted text. */
        readonly helper?: {
          readonly path: string;
          readonly basis: "only-tests" | "unclear" | "limit";
          /** It may hold what a test expects, so only `harness-changes` lifts the rule. */
          readonly data: boolean;
          readonly importedBy?: string;
        };
        /** For `base-change-lost`: the file. Untrusted text. Absent: nothing could be compared. */
        readonly basePath?: string;
      }[];
    }
  | {
      readonly kind: "remote-refused";
      readonly because:
        "workflow-files" | "email-address" | "secret-found" | "merge-queue" | "branch-rules";
    }
  | { readonly kind: "head-moved"; readonly remoteHead: string | null }
  | { readonly kind: "unknown" }
  | { readonly kind: "tampered" };

/**
 * The secret gate's answer. A refusal carries the text of the one notice:
 * file, line and rule id for each finding, never a value.
 */
export type PushScan =
  | { readonly push: true }
  | {
      readonly push: false;
      /** Stable lowercase code for the notice. */
      readonly reason: string;
      readonly what: string;
      readonly why: string;
      readonly actions: readonly string[];
    };

/**
 * What running the repository's own checks on the commits about to be pushed
 * said.
 *
 * - `none`: no command is configured, or nothing was committed; nothing ran.
 * - `passed`: every command passed, or what failed in it fails without the
 *   fix too, test by test, and the test of the fix passed (`old`). `unstable`
 *   names the commands that failed first and passed when they ran again on
 *   the same commit, and `unreliable` single tests that did the same and did
 *   not fail without the fix.
 * - `failed`: a command ran to its end and reported a failure, twice, and it
 *   passes on the commit the round started from: the fix broke it. `output`
 *   is the end of what it printed, which is untrusted text. `notItsFault`
 *   are tests that failed besides, without the fix too or only now and then.
 * - `not-the-fix`: the command fails on the commit the round started from as
 *   well. More than one test can hide behind an exit code, so this does not
 *   say that the fix broke nothing.
 * - `held`: as `passed` with `old`, but it is not to be pushed: `wait`, the
 *   repository wants a person to look (`checks.known_failures`); `unproven`,
 *   no report shows that the test of the fix ran and passed.
 * - `undecided`: the command failed with the fix, and `obstacle` kept the
 *   host from finding out whether it fails without it.
 * - `unknown`: the checks could not be carried out, which is no failure of
 *   the fix: a command did not start or was stopped, a setup command failed,
 *   or the commit holds a link that leads out of its own files.
 */
export type CheckRun =
  | { readonly kind: "none" }
  | ({ readonly kind: "passed" } & CheckNotes)
  | {
      readonly kind: "failed";
      readonly name: string;
      readonly output: string;
      readonly unstable?: readonly string[];
      readonly notItsFault?: TestNames;
    }
  | { readonly kind: "not-the-fix"; readonly name: string }
  | {
      readonly kind: "held";
      readonly why: "wait" | "unproven";
      readonly old: readonly CommandTests[];
    }
  | {
      readonly kind: "undecided";
      readonly name: string;
      readonly obstacle: { readonly name: string; readonly why: CheckObstacle };
    }
  | {
      readonly kind: "unknown";
      readonly name: string;
      readonly why: CheckObstacle;
    };

/** Tests by name. The names come from a report that code of the pull request wrote: untrusted. */
export interface TestNames {
  /** The first ones. */
  readonly names: readonly string[];
  /** How many there are. */
  readonly count: number;
}

/** Tests of one command. */
export interface CommandTests extends TestNames {
  /** The operator's name for the command. */
  readonly command: string;
}

/** What a person should know about checks that did not hold the fix back. */
export interface CheckNotes {
  readonly unstable?: readonly string[];
  /** Which tests failed in the first run of those commands. Only a report can tell. */
  readonly unstableTests?: readonly CommandTests[];
  /** What failed without the fix as well. */
  readonly old?: readonly CommandTests[];
  /** What failed in one of two runs with the fix and did not fail without it. Only a report can tell. */
  readonly unreliable?: readonly CommandTests[];
}

/**
 * Why a command gave no answer. Only a comparison knows the last ones:
 * `out-of-time`, its time (`checks.recheck_timeout`) was over; `unstable`, an
 * earlier command passed on the commit and then failed on it;
 * `tests-unstable`, the command failed twice and no test did;
 * `tests-missing`, tests that pass without the fix did not run with it; and
 * `tests-unclear`, its reports are missing or do not explain every failure.
 */
export type CheckObstacle =
  | ("not-started" | "stopped" | "setup-failed" | "link-leads-out" | "out-of-time" | "unstable")
  | ("tests-unstable" | "tests-missing" | "tests-unclear");

/** A test the fixer names as the proof of a fix. Untrusted, and either part may be missing. */
export interface ProvingTest {
  readonly test?: string | undefined;
  readonly testName?: string | undefined;
}

/** What saving an interrupted run's work did. */
export type PreserveOutcome =
  | { readonly kind: "nothing-to-save" }
  | { readonly kind: "saved"; readonly id: string; readonly bytes: number }
  | { readonly kind: "too-large"; readonly bytes: number };

/** The size of a commit a fixer made. */
export interface FixMeasure {
  /** What it changes against the head the round started from. */
  readonly round: ChangeMeasure;
  /** The whole pull request with it, measured as before a review: against the merge base with the base branch. */
  readonly pull: ChangeMeasure;
}

/**
 * What the operator's setup made of a checkout. `failed` names the command
 * that did not succeed; the checkout is as good as without a setup. An
 * `unusable` one could not be put back to its commit.
 */
export type PreparedCheckout =
  | { readonly kind: "ready" }
  | { readonly kind: "failed"; readonly command: string }
  | { readonly kind: "unusable" };

/**
 * A checkout for a write-profile run. The agent only commits locally (or
 * leaves changes in the tree); every operation here is performed by the
 * host, in the host's own git directory, with credentials the agent never
 * sees.
 */
export interface FixCheckout extends Checkout {
  /** The commit the agent starts from: the requested head, or the host's merge of the base branch into it. */
  readonly start: string;
  /**
   * What `onNewestBase` came to, with the tip of the base branch it read. Null: it was not asked for.
   * `merged`: `start` is that merge, and a push sends it together with the fix. `up-to-date`: the head
   * already has the tip. `conflict`: the checkout is at the requested head, and nothing was merged.
   */
  readonly onBase: {
    readonly kind: "merged" | "up-to-date" | "conflict";
    readonly baseSha: string;
  } | null;
  /**
   * Runs the operator's setup (`checks.setup`) here, once, before an agent
   * works in the checkout. Nothing it does becomes part of the fix: only
   * ignored files stay. Can take minutes. `signal` ends the commands.
   */
  prepare(signal: AbortSignal): Promise<PreparedCheckout>;
  /** Commits changes the agent left uncommitted, as the host. Resolves true when a commit was made. */
  commitLeftovers(): Promise<boolean>;
  /**
   * What each commit between the starting head and the local head adds, commit by commit, as
   * `git log -p` prints it; empty when nothing was committed. One net diff would hide a secret that
   * one commit adds and a later one removes, and both would be pushed.
   */
  pendingDiff(): Promise<string>;
  /** The local head: the commit id a push would send. `start` when nothing was committed. */
  head(): Promise<string>;
  /**
   * Every commit a push of `head` brings that `start` does not already have,
   * `start` itself excluded, newest first. Read before the push so the record
   * of the push can name each of them.
   */
  broughtCommits(start: string, head: string): Promise<readonly string[]>;
  /**
   * Measures `commit`, without what the size limits leave out (lockfiles,
   * excluded paths, files the base branch marks generated).
   */
  measure(commit: string): Promise<FixMeasure>;
  /**
   * Runs the operator's checks on `commit`, the one a push would send. It
   * changes nothing in the checkout. Can take minutes: facts that guard the
   * push are read again afterwards. `signal` ends the commands, and only them.
   *
   * @param proofs one per finding the fixer claims to have fixed: the test
   *   that proves it, as the fixer names it
   */
  runChecks(commit: string, proofs: readonly ProvingTest[], signal: AbortSignal): Promise<CheckRun>;
  /**
   * Applies the host's diff policy and, with `send`, pushes without force,
   * guarded by the starting head. With `dry-run` the policy runs and nothing
   * is sent: the answer is `would-push` in place of `pushed`. The
   * handler asks for `send` only when the repository's write mode is `live`,
   * and the host's push asks the write guard once more: when the mode changed
   * in between, `send` answers `would-push` and nothing left the host.
   *
   * @param commit the commit the caller scanned and checked; any other head is refused.
   */
  push(mode: "send" | "dry-run", commit: string): Promise<FixPushOutcome>;
  /**
   * Keeps the commit a dry run accepted, so that a later step of shadow mode
   * can look at it. `too-large`: it exceeds what may be stored, and nothing
   * was. Called only after `push("dry-run")` answered `would-push`; it throws
   * for a commit no dry run accepted.
   */
  keepCommit(): Promise<"kept" | "too-large">;
  /** Saves every unpushed and uncommitted change as a patch tied to the thread and the starting head. */
  preserve(reason: string): Promise<PreserveOutcome>;
  /**
   * Measures a `fixed` claim against the pushed branch, or after a dry run
   * against the local head. The agent's word is not an input.
   */
  observeClaim(claim: {
    readonly sha: string;
    readonly test?: string;
    readonly testName?: string;
  }): Promise<FixClaimObservation>;
  /**
   * The git mode of `path` at the commit this round is judged against: the
   * head that was pushed, or the unchanged checkout when nothing was. Null
   * when the path is unsafe or is not in that commit. A symlink is reported
   * as `120000` and is not followed.
   */
  sourceFile(path: string): Promise<string | null>;
}

/** The only way the fix handler gets a checkout. */
export interface FixCheckoutPort {
  acquire(request: CheckoutRequest): Promise<FixCheckout>;
}

/** A required check that failed at the head. The name and the link are untrusted text. */
export interface FailingCheck {
  readonly name: string;
  readonly url?: string;
  /** `CheckRun.pipelineId`: names the run whose log is read. Absent: the log is not available. */
  readonly pipelineId?: string;
  /** `CheckRun.annotationsId`: names the remarks of the check. */
  readonly annotationsId?: string;
  /** `CheckRun.sourceId`, for a check on a merge queue's commit: who produced it. */
  readonly sourceId?: string;
  /**
   * When the check failed on a merge queue's commit: the time that queue
   * removed the pull request. The finding then names that commit, and a later
   * removal is a different finding.
   */
  readonly queueRemoval?: string;
}

/** How the log of a failing check may be handed to the fixer. */
export interface CheckLogSettings {
  /** `checks.failure_log_limit`, in bytes, for all failing checks of a round together. */
  readonly maxBytes: number;
  /** Finds credentials this installation knows by value (`SecretValueRegistry.spans`). */
  readonly locateSecrets: SecretLocator;
}

/** The per-repository settings of the fix step. Read from configuration or the base branch only. */
export interface FixSettings {
  readonly fix: RoleSettings;
  /**
   * `fix.distinct_from_reviewer`: an agent never answers findings it raised
   * itself (`require`), or only when no other agent can run now (`prefer`).
   */
  readonly distinctFromReviewer: Independence;
  /**
   * The secret gate: scans the diff that is about to be pushed and decides.
   * Composition builds it from the security module (`scanDiff`, then
   * `decidePush`) with the allow-list of the BASE branch, so a pull request
   * cannot allow-list itself. The handler calls it before every push and
   * pushes only on `push: true`; a throw is a refusal.
   */
  scanPush(diff: string): PushScan;
  readonly claimPolicy: FixClaimPolicy;
  /**
   * The required checks that fail at the pull request's head, read now. It
   * must be the gate's own answer (the same required set and producers), or
   * the gate and the fixer disagree about what is red. A failed read throws;
   * it is never "nothing fails".
   */
  failingChecks(pull: PullRequest): Promise<readonly FailingCheck[]>;
  readonly checkLog: CheckLogSettings;
  /**
   * Whether the host may merge the base branch into the pull request
   * (`sync.policy: merge-base`). A failure of the merge queue is then worked
   * on in a checkout with the newest base, where it shows.
   */
  readonly mergesBase: boolean;
  /** `fix.max_queue_repairs`: at how many commits of a pull request a failure of the merge queue is worked on. */
  readonly maxQueueRepairs: number;
  /** False for a thread the host must not resolve, such as one an external reviewer opened. */
  mayResolveThread(thread: ReviewThread): boolean;
  /**
   * The read-only decision before a fix (`fix.decide_first`). Off: the fixer
   * is not preceded by that call. `models` are the only ones it may run with.
   * `timeoutMs` is its own time limit. `template` is the decider prompt.
   */
  readonly decideFirst: {
    readonly enabled: boolean;
    readonly models: readonly string[];
    readonly timeoutMs: number;
    readonly template: string;
  };
}
