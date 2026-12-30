/**
 * What the review and fix handlers need from outside, as narrow interfaces.
 *
 * A handler is a thin IO shell: every decision it makes is a pure function
 * from another module, and every boundary it crosses is declared here so an
 * in-memory fake can stand in for it. Composition code builds these from
 * the real modules (the code host, the stores, the workspace manager, the
 * agent executor); nothing here names a concrete implementation.
 */
import type { BuildItemStore } from "../../core/buildItems.js";
import type { LeaveSlot } from "../../core/buildSlot.js";
import type { ConcernRules } from "../build/concerns.js";
import type { PlanRules } from "../build/judgePlan.js";
import type { BuildOrder } from "../build/rankBuilds.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type {
  AccountPlace,
  AgentRunStore,
  BreakerStore,
  BudgetLedger,
  ExhaustionEvent,
  HandlerContext,
  UsageAmount,
  VerdictLog,
} from "../../core/types.js";
import type { ChangedFile, CodeHost, PullRequest, RepoRef } from "../../forge/types.js";
import type {
  CapabilityProfile,
  Independence,
  RoleAssignment,
  RunnerAuth,
  RunnerRegistry,
  RunRequest,
  RunResult,
  Runner,
} from "../../runners/types.js";
import type { PromptOverlay } from "../prompts.js";
import type { RepoInstructions } from "./repoInstructions.js";
import type { IgnoredSpecLines, Severity } from "../types.js";
import type { StepKey } from "../stepBudget.js";
import type { HandlerDeps, StagePolicy } from "./deps.js";
import type { PlanRunPorts } from "./planRun.js";
import type { BaseCheckoutPort } from "./planTurn.js";
import type { FixCheckout, FixCheckoutPort, FixSettings, PushScan } from "./fixPorts.js";
import type { BuildCheckoutPort } from "./buildPorts.js";
import type { BuildAnswerStore } from "../stores/buildAnswers.js";
import type { ResolvePorts, SyncStepPorts } from "./syncPorts.js";

/** The stage policy of a repository, with what happens to the findings of an advisory internal review. */
export interface ReviewStagePolicy extends StagePolicy {
  /** Advisory findings are handed to the fixer, or only posted. */
  readonly advisoryFindings: "fix" | "post-only";
}

/** How one agent role is run for a repository. */
export interface RoleSettings {
  readonly assignment: RoleAssignment;
  /** The role's prompt template, read from configuration or the base branch, never from the pull request head. */
  readonly template: string;
  readonly timeoutMs: number;
  readonly idleTimeoutMs?: number;
  /** Cap on the untrusted context placed in one prompt, in characters. */
  readonly maxDataChars: number;
  /** What one run is expected to cost; reserved against the budgets before the run starts. */
  readonly estimate: UsageAmount;
}

/**
 * What composition supplies per repository for the agent steps, from
 * configuration or the base branch only. Null from `settingsFor` means the
 * repository has no agent configuration, and nothing is run.
 */
export interface AgentRepoSettings {
  /** The internal review's role, or null when the repository has none (`review.internal: off`). */
  readonly review: RoleSettings | null;
  /** `review.base_changes`, or null when the review is not to be asked whether the change is still needed. */
  readonly baseChanges: BaseChangeLimits | null;
  /** `review.advisory_findings`: what happens to the findings of an advisory internal review. */
  readonly advisoryFindings: "fix" | "post-only";
  /**
   * `review.blocking_severities`: the severities an advisory stage's finding
   * must have to be worth a fix round. A finding of an external reviewer ranks as MAJOR.
   */
  readonly fixSeverities: readonly Severity[];
  /**
   * `review.distinct_from_fixer`: a head Hail's own fixer pushed is never
   * reviewed by an agent that worked on it (`require`), or only when no other
   * agent can run now (`prefer`).
   */
  readonly distinctFromFixer: Independence;
  /** Automatic re-runs of a step that produced no usable result, per head. */
  readonly maxAutoRetries: number;
}

/** Everything a step decides from, resolved once per job from the kit's settings and {@link AgentRepoSettings}. */
export interface AgentStepSettings extends AgentRepoSettings {
  readonly stages: ReviewStagePolicy;
  /** Hidden-marker namespace, or null where the forge keeps no hidden markers. */
  readonly markerNamespace: string | null;
  /** Every command tag in force, so posted model text cannot issue one. */
  readonly commandTags: readonly string[];
  /** The tag a trusted human writes to ask for another attempt; named in notices. */
  readonly retryTag: string;
}

/**
 * The code host a handler is given. It is always the one composition wrapped
 * with `guardWrites`: the write guard recognises that exact object, so a
 * handler holding any other host is refused every write.
 */
export type HandlerHost = CodeHost;

/**
 * Why an agent that may read outside its checkout does not start: anybody can
 * read the repository (or nobody could say), nobody accepted it for the role,
 * or the worker's user can open the sign-in of another program.
 */
export type ReadingRefusal = "public" | "not-accepted" | "sign-ins";

/**
 * Looks whether an agent may work on a pull request although it may read files
 * outside its checkout. Null: it may. Otherwise why not. One look asks the
 * code host and each CLI at most once, however many turns the job takes.
 * Throws when the code host gave no answer, so the job comes back.
 */
export type ReadingLook = (run: {
  readonly threadKey: string;
  /** For work on an issue, whose thread key does not name the repository. */
  readonly repository?: RepoRef;
  readonly role: string;
  readonly profile: CapabilityProfile;
  readonly runner: string;
}) => Promise<ReadingRefusal | null>;

/** A checkout request: one pull request at one exact commit, for one job. */
export interface CheckoutRequest {
  readonly pull: PullRequest;
  readonly headSha: string;
  readonly threadKey: string;
  /** The job that owns the checkout in the resource ledger. */
  readonly jobId: string;
  readonly profile: CapabilityProfile;
  readonly signal: AbortSignal;
  /** Called when host work in the checkout, such as a claimed test, shows progress. */
  readonly onActivity?: () => void;
  /**
   * For a fix: the host first merges the tip of the base branch into the
   * checkout, and pushes nothing. `FixCheckout.onBase` says what came of it.
   */
  readonly onNewestBase?: boolean;
}

/** How much of the base's side a review is given. */
export interface BaseChangeLimits {
  /** Files shown with the base's diff. The others are named. */
  readonly maxFiles: number;
  /** Lines of diffs in all. */
  readonly maxLines: number;
}

/** The files a pull request changes and its base changed too since the two parted. Repository text: untrusted. */
export interface BaseChanges {
  /** The commit both sides are compared with. */
  readonly mergeBase: string;
  readonly baseTip: string;
  /** Never empty. */
  readonly files: readonly {
    readonly path: string;
    /** The id of its contents at the tip of the base. Null: not there. */
    readonly blob: string | null;
    /** What the base did to it, or the hunks nearest to the pull request's own. Null: nothing is shown. */
    readonly diff: string | null;
    /** True when `diff` leaves hunks out. */
    readonly partial: boolean;
  }[];
}

/**
 * One file at one commit.
 * `text` is a regular file. `absent` is a commit that can be read and has no
 * such path. `unreadable` is a missing commit, a symlink, anything else that
 * is not a regular file, a file over 1 MiB, or a file that is not text.
 */
export type FileAtCommit =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

/** A new file of the pull request and the base's file that has its path, or its leading number in the same folder. Repository text: untrusted. */
export interface TakenName {
  readonly path: string;
  /** Equal to `path` when that very file is there now. */
  readonly takenBy: string;
}

/**
 * A prepared checkout and the duty to give it back. The implementation
 * registers the checkout in the resource ledger before creating anything;
 * the handler calls `release` in a `finally`, on success and on failure.
 */
export interface Checkout {
  /** The directory an agent runs in. */
  readonly cwd: string;
  /** A registered per-job directory the agent may write to. */
  readonly scratchDir: string;
  /** Whether a commit is in the history of the head the checkout was made at. The id is untrusted. */
  contains(sha: string): Promise<boolean>;
  /**
   * What the base branch, read from the remote now, did to the files of this
   * change since the two parted. Null when it touched none of them;
   * `"unknown"` when the two have no commit in common, which is a doubt and
   * never "none".
   */
  baseChanges(limits: BaseChangeLimits): Promise<BaseChanges | "unknown" | null>;
  /** The new files of this change whose name or number the base, read from the remote now, has given away. */
  takenNames(): Promise<readonly TakenName[]>;
  /**
   * One file at `commit`, read in the host's git directory, never from the
   * agent's working tree. `absent` only when that commit can be read and has
   * no such path. A missing commit, a symlink, anything that is not a regular
   * file, a file over 1 MiB and a file that is not text are `unreadable`. A
   * failure of git itself throws.
   */
  readAt(commit: string, path: string): Promise<FileAtCommit>;
  /**
   * The blob id of a regular file at `commit`, read the same way as
   * {@link readAt}. Null when there is no regular file there or the commit
   * cannot be read. A symlink is not followed. A failure of git itself throws.
   */
  blobAt(commit: string, path: string): Promise<string | null>;
  /**
   * The merge base of the pull request's head and the base branch's tip, the
   * same base a diff is taken from. `"unknown"` when the two have no commit
   * in common. Read from the host's git.
   */
  mergeBase(): Promise<string>;
  /** The checkout's row in the resource ledger. A process that runs in it is registered as depending on it. */
  readonly workspaceId: string;
  /**
   * Idempotent; never throws. With `processLeft`, a process that ran in it
   * could not be ended: the checkout is then neither removed nor used again.
   */
  release(options?: { readonly processLeft?: boolean }): Promise<void>;
}

/** The only way a handler gets a checkout. Throws a classified error when the head is not the requested commit. */
export interface CheckoutPort {
  acquire(request: CheckoutRequest): Promise<Checkout>;
}

/** A checkout of a commit that only shadow mode made, with its change against the base branch. */
export interface UnpushedCheckout extends Checkout {
  readonly files: readonly ChangedFile[];
  readonly diff: string;
}

/** The only way a handler gets at a commit of shadow mode. */
export interface UnpushedCheckoutPort {
  /**
   * Checks out `commitSha`, which was built on `headSha`. Null: the stored
   * commit is gone or damaged, and nothing was created that is left behind.
   */
  acquire(request: UnpushedCheckoutRequest): Promise<UnpushedCheckout | null>;
  /**
   * The same, for a further fix round. A commit made in it is checked and
   * kept like the first one, against the head on the code host; nothing in
   * this checkout can be sent.
   */
  acquireFix(request: UnpushedCheckoutRequest): Promise<(UnpushedCheckout & FixCheckout) | null>;
}

/** Names the stored commit beside the head of the pull request it was built on. */
export interface UnpushedCheckoutRequest extends CheckoutRequest {
  readonly commitSha: string;
}

/** A run request with its mandatory result nonce, as the agent executor reads it. */
export type NoncedRunRequest = RunRequest & { readonly resultNonce: string };

/** Runs one agent to completion. Never throws for a failed run; the failure is in the result. */
export interface AgentPort {
  run(runner: Runner, request: NoncedRunRequest): Promise<RunResult>;
}

/**
 * Durable counters per `(thread, head, step)`. They live in the store so a
 * re-delivered or re-queued job gets no fresh allowance.
 */
export interface StepLedger {
  /** The current count (0 when never spent). */
  read(key: StepKey): Promise<number>;
  /** Adds one and returns the new count. */
  spend(key: StepKey): Promise<number>;
  /** The counts of one step for every head of a thread. */
  byHead(threadKey: string, step: string): Promise<Readonly<Record<string, number>>>;
  /** Forgets the count: a trusted person asked for another try. Harmless when repeated. */
  forgive(key: StepKey): Promise<void>;
}

/** The instruction text that may reach a prompt's instruction section, already checked for provenance. */
export interface TrustedInstructions {
  /** `Spec:` lines taken from a body whose last editor is trusted; empty otherwise. */
  readonly specLines: readonly string[];
  /** `Spec:` lines that do not count. The handlers log it, and a review says so in its summary. */
  readonly ignoredSpecLines?: IgnoredSpecLines;
  readonly overlay?: PromptOverlay;
  /** What became of the repository's own rules file. Absent: none is configured. */
  readonly repoFile?: RepoInstructions;
}

/** Which issue a stored planner answer belongs to: it goes when the issue's row goes. */
export interface PlanAnswerOf {
  readonly forge: string;
  readonly repoId: string;
  readonly issue: number;
}

/** The stored answers of one issue, as `runPlan` asks for them. */
export type PlanAnswerStore = (
  of: PlanAnswerOf,
) => Pick<PlanRunPorts, "stored" | "storeRaw" | "storeFinal">;

/** What planning an issue needs. Nothing here posts or decides. */
export interface PlanningPorts {
  /** The planner's role in a repository, or null where building is off. Its label rules are still open. */
  settingsFor(repo: RepoRef): RoleSettings | null;
  /** Checkouts of the base branch. */
  readonly checkouts: BaseCheckoutPort;
  /** The paid answers, by {@link planRunId}. */
  readonly answers: PlanAnswerStore;
  /** How a repository builds, or null when it is not configured. */
  buildFor(repo: RepoRef): BuildSettings | null;
  /** What Hail remembers about each issue. */
  readonly items: Pick<
    BuildItemStore,
    "get" | "insert" | "compareAndSet" | "list" | "begun" | "byPullNumber" | "savePlaces"
  >;
  /** Moves an issue out of its planning or building slot and queues the next look, both or neither. */
  leaveSlot(input: LeaveSlot): Promise<boolean>;
}

/** What building an issue needs. */
export interface BuildingPorts {
  settingsFor(repo: RepoRef): RoleSettings | null;
  readonly checkouts: BuildCheckoutPort;
  readonly answers: BuildAnswerStore;
  /** `build.corrections`: how often the agent may correct a build that the checks refused. */
  corrections(repo: RepoRef): number;
  maxChangedLines(repo: RepoRef): number;
  /** `build.max_replans`: how often a moved base may cause a new plan in one round. */
  maxReplans(repo: RepoRef): number;
  /** `build.pr_title`, also the subject of the one commit. */
  titleTemplate(repo: RepoRef): string;
  /** Whether the push policy guards the file as a test. */
  isTestFile(repo: RepoRef, path: string): boolean;
  /** The secret scan of everything a build adds. */
  scanPush(repo: RepoRef, diff: string): PushScan;
}

/** The `build` section of one repository, resolved. */
export interface BuildSettings {
  readonly enabled: boolean;
  readonly label: string;
  readonly order: BuildOrder;
  readonly maxOpenPrs: number;
  readonly attempts: number;
  /** The command words that answer Hail on an issue. */
  readonly tags: { readonly approve: string; readonly answer: string };
  readonly unreadWaitMs: number;
  /** `build.place_notice_after`: how long a finished build waits for a place before a person hears of it. */
  readonly placeNoticeMs: number;
  readonly protectedPaths: readonly string[];
  readonly concerns: ConcernRules;
  readonly neverDocumentation: readonly string[];
  readonly rules: PlanRules;
}

/**
 * The agent-step dependencies of the handler bundle: what the review and fix
 * handlers need beyond the kit (`HandlerDeps`), which carries them as its
 * `agentStep` member.
 */
export interface AgentStepPorts {
  /** The agent settings of a repository, or null when it has none (nothing is run). */
  settingsFor(repo: RepoRef): AgentRepoSettings | null;
  /** The fix step's settings, or null when the repository has no fixer: nothing is run, and open findings go to a person. */
  fixSettingsFor(repo: RepoRef): FixSettings | null;
  /** Reads what may instruct the agent for this pull request. Text of the pull request itself is never among it unless trusted. */
  instructionsFor(pull: PullRequest): Promise<TrustedInstructions>;
  /**
   * Labels on the pull request that a person who may command `role` set, among
   * `wanted`. Null when who set one of them cannot be read, so no rule applies.
   * Absent: the choice ignores labels.
   */
  trustedLabels?(
    threadKey: string,
    role: string,
    wanted: readonly string[],
  ): Promise<readonly string[] | null>;
  readonly steps: StepLedger;
  readonly verdicts: VerdictLog;
  readonly budget: Pick<BudgetLedger, "reserve" | "settle" | "release">;
  readonly breakers: BreakerStore;
  readonly runners: RunnerRegistry;
  runnerAuth(runnerId: string): RunnerAuth;
  /** The account behind a runner's sign-in, or null for a runner that shares none (an API key). */
  accountOf(runnerId: string): AgentAccount | null;
  /** A fresh {@link ReadingLook}, one for each job that starts agents. */
  readingLook(): ReadingLook;
  /** How many checkouts of a pull request are still on this machine although no job uses them. */
  leftCheckouts(threadKey: string): Promise<number>;
  /**
   * Applies the exhaustion policy when a provider or one of Hail's own
   * budgets ran out. It must open the breaker the policy names before it
   * resolves: assignment reads only breakers, so the handler's next
   * assignment then moves to a failover runner or reports a pause.
   *
   * @returns true when a breaker is open and the handler assigns again; false
   * when the policy says to stop this pull request. Never false for a provider.
   */
  onExhaustion(
    event: ExhaustionEvent,
    subject: {
      readonly threadKey: string;
      /** For work on an issue, whose thread key does not name the repository. */
      readonly repository?: RepoRef;
      readonly role: string;
      /** The runner that ran out, or was about to run. */
      readonly runner: string;
      /** Label-resolved role assignment from the turn that exhausted. */
      readonly assignment?: RoleAssignment;
    },
  ): Promise<boolean>;
  readonly runs: Pick<AgentRunStore, "start" | "startWithin" | "finish">;
  readonly agents: AgentPort;
  readonly checkouts: CheckoutPort;
  /** What planning an issue needs. Absent: this process plans none. */
  readonly planning?: PlanningPorts;
  /** What building an issue needs. Absent: no repository builds here. */
  readonly building?: BuildingPorts;
  /** Checkouts of the commits shadow mode keeps. */
  readonly unpushedCheckouts: UnpushedCheckoutPort;
  /** Checkouts for write-profile runs, which the host commits in and pushes from. */
  readonly fixCheckouts: FixCheckoutPort;
  /** Checkouts in which the host brings a branch up to date with its base. No agent is involved. */
  readonly sync: SyncStepPorts;
  /** Who settles a conflict with the base, the count of the tries, and the checkouts for it. */
  readonly conflicts: ResolvePorts;
  /**
   * Whether one more fix round can still end before this process has to.
   * Asked before a correction inside a running job. Absent: the process has
   * no time limit.
   */
  readonly anotherFixRoundFits?: () => boolean;
  /** This host's name, for the agent-run row. */
  readonly hostName: string;
  /**
   * A new file for the log of one agent run, where only the host writes. It
   * is named, not made: the executor registers it before it exists.
   */
  transcriptFor(run: { readonly threadKey: string; readonly role: string }): string;
  /** A fresh, unguessable result nonce: 16 to 64 letters, digits, `_` or `-`. */
  newNonce(): string;
}

/** The account behind a runner's sign-in, and what to do when it has no free place. */
export interface AgentAccount extends AccountPlace {
  readonly whenBusy: "wait" | "failover";
}

/** What the review and fix handlers work with: their own ports and the kit they came in. */
export type AgentStepDeps = AgentStepPorts & { readonly kit: HandlerDeps };

/** The handlers' view of the bundle. Pure: no IO, nothing copied but references. */
export function agentStepDeps(kit: HandlerDeps): AgentStepDeps {
  return { ...kit.agentStep, kit };
}

/**
 * A handler as this module builds it: a core `Handler` whose outcome also
 * names the jobs that continue the thread. The worker stores both in one
 * write.
 */
export type StepHandler = (ctx: HandlerContext) => Promise<OutcomeWithFollowUps>;
