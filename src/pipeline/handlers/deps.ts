import type { BuildItemStore } from "../../core/buildItems.js";
import type { ShadowDecisionStore } from "../../core/shadowDecisions.js";
import { COMMENT_HOLD_WORD } from "../../util/holdTag.js";
import type { AuditStore } from "../../authz/audit.js";
import type { CommandPolicy } from "../../authz/command.js";
import type { DenialNoticeMode } from "../../authz/denialNotice.js";
import type { CommandRateLimits, CommandSpendStore } from "../../authz/rateLimit.js";
import type { PermissionLookup } from "../../authz/types.js";
import type { SelfIdentity } from "../../core/selfEvents.js";
import type { Clock, EffectLedger, HoldActor, HoldStore, JobStore } from "../../core/types.js";
import type { Logger, ThreadStore, WaitStore } from "../../core/types.js";
import type { ConsentPolicy, ForgeRegistry, IsoTime, RepoRef } from "../../forge/types.js";
import type { ChangeMeasure } from "../limits/sizeTypes.js";
import type { MergeStepPorts } from "./gateFacts.js";
import type { AgentStepPorts } from "./ports.js";
import type {
  CommandConsentStore,
  ConsentContext,
  ConsentReader,
  OptInByRole,
} from "../consent/index.js";
import type { RequestsFrom } from "../gate/changeRequests.js";
import type { NamedBranches } from "../merge/ownBranch.js";

/**
 * Whether a review stage runs for a repository. `required`: it runs and its
 * verdict gates the merge. `advisory`: it runs and its verdict is posted but
 * does not block. `off`: it never runs and no model is called for it.
 */
export type StageMode = "required" | "advisory" | "off";

/** Which review stages a repository runs. Configuration decides; a missing verdict never does. */
export interface StagePolicy {
  readonly internal: StageMode;
  readonly external: StageMode;
}

/** A step the loop governor bounds, under the governor's own names (`src/pipeline/limits`). */
export type LoopStep = "review" | "fix" | "external" | "update";

/**
 * What the loop governor is asked: may this thread start one more round of
 * `step` at `headSha`?
 *
 * Invariant: the handler passes no counter of its own. The budget is per
 * `(thread, head, step)` and per pull request, and the governor builds its
 * full state for that question (rounds at this head, rounds for the pull
 * request, review history, size facts, extend grants, elapsed time) from the
 * stores behind this seam, so there is one count and one place it is kept.
 */
export interface LoopQuestion {
  readonly threadKey: string;
  readonly headSha: string;
  /** The step about to be enqueued, under the governor's own name. */
  readonly step: LoopStep;
  /**
   * The commit the round is spent at when it is one of shadow mode that the
   * code host does not have. The change is still measured at `headSha`.
   */
  readonly unpushedSha?: string;
  /**
   * The asker only plans the step, and the job that runs it asks again before
   * a model is called. The router and the gate set it: they run on workers
   * without git, so nothing is measured for them. A stored size is used, and
   * without one the step is planned.
   */
  readonly planning?: true;
  /**
   * Nothing is started with the answer; it goes into a text. No extension is
   * spent, so a `continue` that needs one is as good as any other.
   */
  readonly onlyAsking?: true;
  /**
   * For `update`: the tip of the base branch that would be merged in, as the
   * router or the gate read it from the code host. The base branch can move
   * while the job waits, so the handler that runs the update asks again with
   * the tip it fetched.
   */
  readonly baseSha?: string;
  /** For `update`: whether a model would resolve a conflict. Omitted counts as yes. */
  readonly conflict?: boolean;
  /**
   * For a conflict: every file that conflicts now, without the lockfiles the
   * host regenerates. Only a job with a checkout knows them, so a planning
   * question leaves them out and is answered from the other limits. Every
   * other question about a conflict must name at least one.
   */
  readonly conflictFiles?: readonly ConflictFile[];
  /**
   * For `fix`: the round has run, and the commit it made changes this many
   * lines (added plus removed, without what the size limits leave out). With
   * it, the whole pull request would measure `pull`. The question is then
   * whether it may be pushed, not whether a round may start.
   */
  readonly push?: { readonly changedLines: number; readonly pull: ChangeMeasure };
}

/** One file that conflicts when the base branch is merged in. */
export interface ConflictFile {
  readonly path: string;
  /** The name before, where git reports a rename. */
  readonly renamedFrom?: string;
  /** Number of the pull request that brought in the other side, where known. */
  readonly otherPr?: number;
}

/** A file that conflicted before in this pull request. */
export type RepeatedConflict = Pick<ConflictFile, "path" | "otherPr">;

/**
 * What the governor's `continue` for a conflict is good for: exactly one
 * attempt. Hand it to `ConflictTries.started` as it is.
 */
export interface ConflictTry {
  /** Which attempt of the pull request it is, counted from 1. */
  readonly ordinal: number;
  /** Comment id of the limit grant the attempt uses up, or null. */
  readonly extension: string | null;
}

/**
 * The governor's answer. `continue`: enqueue the step. `stop`: the loop ends
 * with one notice. `park`: the thread waits, with an expiry, for a human
 * command. `reason` is a stable lowercase code and `detail` is host-written.
 */
export type LoopVerdict =
  | {
      readonly action: "continue";
      /**
       * Before a fix: how many lines it may change before a size limit would
       * stop it. The fixer is told. Before the push the host asks again, with
       * the lines the fix really changes.
       */
      readonly lineAllowance?: number;
      /** A size limit set to `warn` was passed: host-written text for the one notice this commit gets. */
      readonly warning?: string;
      /** To a planning question only: no size is stored for this head and base tip yet. */
      readonly unmeasured?: true;
      /**
       * Before a push, always: the size of the pull request before the first
       * fix, to be stored with the round. Null: not known.
       */
      readonly sizeBefore?: number | null;
      /** To a question that names conflicting files, always. */
      readonly conflictTry?: ConflictTry;
      /** Files that conflict again, for the pull request's normal status text. Absent when there are none. */
      readonly repeated?: readonly RepeatedConflict[];
    }
  | {
      readonly action: "stop";
      readonly reason: string;
      readonly detail: string;
      /** Set when no `extend` lifts it. */
      readonly atCeiling?: true;
    }
  | {
      readonly action: "park";
      readonly reason: string;
      readonly detail: string;
      readonly atCeiling?: true;
      readonly until: Date;
    };

/**
 * The answer of the ownership seam. `epoch` identifies the lease the answer
 * was read under: a write decided under one epoch must not be sent under
 * another, because another instance took the repository over in between. A
 * refusal has no epoch, so there is no absent value two answers could agree on.
 *
 * `notNow` says that this installation serves the repository but does not
 * hold its lease at the moment, or could not read it. Work for it is then
 * put back, never dropped: whoever holds the repository does it.
 */
export type OwnershipGrant =
  | { readonly allowed: true; readonly epoch: number }
  | { readonly allowed: false; readonly notNow?: boolean };

/** When an opt-in began. */
export interface OptInTime {
  readonly at: IsoTime;
  /**
   * True when the code host stated the time. Otherwise it is Hail's own clock,
   * read some time after the opt-in, and says nothing about the order of the
   * opt-in and a comment.
   */
  readonly stated: boolean;
}

/**
 * Hail's own record of when a pull request's current opt-in began. A command
 * counts only when its comment was created after this time, so text written
 * before a maintainer opted the pull request in can never start work.
 */
export interface OptInStore {
  /**
   * The opt-in in force, or null when the pull request is not opted in. Throws when unreadable.
   * `since` is when it was opted in for the first time, whatever was taken back since.
   */
  get(threadKey: string): Promise<(OptInTime & { readonly since: IsoTime }) | null>;
  /**
   * Records an opt-in. Idempotent: an opt-in already in force keeps its time
   * and its actor. `byId` is the stable account id of who opted the pull
   * request in, for the record only; pass it whenever the forge named one.
   * `stated`: see {@link OptInTime}; false unless it is given.
   */
  open(threadKey: string, at: IsoTime, byId?: string, stated?: boolean): Promise<OptInTime>;
  /** Ends the opt-in in force. A later `open` starts a new one. */
  close(threadKey: string): Promise<void>;
}

/** A one-time raise of the loop limits for one pull request at one head, given by an authorised human. */
export interface LimitGrant {
  readonly threadKey: string;
  readonly head: string;
  readonly grantedBy: HoldActor;
  /** The comment that carried the command; one grant per comment. */
  readonly commentId: string;
}

/**
 * Durable limit grants. The loop governor reads them; the `extend` command
 * writes them. A grant never removes a limit: it lets the governor allow a
 * bounded extra amount, once.
 */
export interface LimitGrantStore {
  /** Records a grant. Idempotent per `(threadKey, commentId)`. @returns true when newly recorded. */
  grant(grant: LimitGrant): Promise<boolean>;
}

/** The plain-text command tags in force for a repository. All configurable. */
export interface CommandTagSet {
  readonly review: string;
  readonly fix: string;
  readonly retry: string;
  readonly extend: string;
  readonly hold: string;
  readonly unhold: string;
  /** Clears one person's "Request changes" review: the tag, then the review id. */
  readonly clearReview: string;
  /** Accepts named paths of one merge of the base, or that the merge could not be compared. */
  readonly acceptBaseLoss: string;
  readonly on: string;
  readonly off: string;
  readonly approve: string;
}

/** Default command tags. */
export const DEFAULT_COMMAND_TAG_SET: CommandTagSet = {
  review: "bot:review",
  fix: "bot:fix",
  retry: "bot:retry",
  extend: "bot:extend",
  hold: COMMENT_HOLD_WORD,
  unhold: "bot:unhold",
  clearReview: "bot:clear-review",
  acceptBaseLoss: "bot:accept-base-loss",
  on: "bot:on",
  off: "bot:off",
  approve: "bot:approve",
};

/**
 * The settings of one repository that handlers decide from, already resolved
 * by composition code from the configuration on the BASE branch. Handlers
 * never read configuration themselves and never read it from a pull request.
 */
export interface RepoSettings {
  /** How soon a gate that waits for checks looks again. Present only where no webhook reports them. */
  readonly checksLookMs?: number;
  readonly consent: ConsentPolicy;
  /** The identity questions consent asks; used when command consent is refreshed. */
  readonly consentContext: ConsentContext;
  /** Who else may opt in, by the role the code host states now. Absent: only the listed people. */
  readonly optInByRole?: OptInByRole;
  /** Role sources, the permission matrix and the edited-comment rule. */
  readonly authz: CommandPolicy;
  /**
   * Account ids of every external reviewer configured for the repository, at
   * whatever stage strength. What they write in a review thread reaches the
   * fixer, as quoted data. It gives them no role and no command.
   */
  readonly externalReviewerIds: readonly string[];
  /** Whether a trusted person's request for changes starts the fixer (`fix.on_change_request`). */
  readonly fixOnChangeRequest: boolean;
  readonly rateLimits: CommandRateLimits;
  readonly denialNotice: DenialNoticeMode;
  readonly tags: CommandTagSet;
  /**
   * `block`: a plain loss, or a comparison that will not succeed later, refuses
   * the merge. `report`: the finding is said once and stops nothing.
   */
  readonly lostBaseChanges: "block" | "report";
  /**
   * When true, an acceptance counts only from somebody who is neither the
   * author of the pull request nor an author or committer of the merge.
   */
  readonly lostBaseSecondPerson: boolean;
  /** The words that hold the merge, in the description and in comments: the configured one first. */
  readonly holdMarkers: readonly string[];
  /** False: nobody lifts a hold by editing the description (`trust.body_trust: none`). */
  readonly holdEndsWithLine: boolean;
  /** Whose request for changes blocks a merge (`approval.change_requests`). */
  readonly requestsFrom: RequestsFrom;
  /** Hidden-marker namespace, or null where the forge strips or shows HTML comments. */
  readonly markerNamespace: string | null;
  /** Who is mentioned when a notice waits for a person, as the operator wrote the names. Empty lists: nobody. */
  readonly mentions: { readonly people: readonly string[]; readonly teams: readonly string[] };
  /** Name of the check Hail publishes for its reviews (`checks.publish`). Absent: it publishes none. */
  readonly reviewCheck?: string;
  /** Name of the check that nothing holds the pull request back (`checks.publish.clear`). Absent: it publishes none. */
  readonly clearCheck?: string;
  /** Findings of an `advisory` external review go to the fixer, once for a commit. Omitted: they are only recorded. */
  readonly fixesAdvisory?: boolean;
  readonly reconcile: ReconcileSettings;
  /** The branches Hail never pushes to as the branch of a pull request, besides the default branch. */
  readonly namedBranches: NamedBranches;
}

/** How `reconcile.repo` tells lost work from work that is only late. */
export interface ReconcileSettings {
  /** A pull request that changed less than this long ago is left alone: its event may be on the way. */
  readonly settleMs: number;
  /** A pull request Hail has never seen is looked at only when it changed within this time. */
  readonly lookbackMs: number;
}

/**
 * The slice of the metrics registry handlers record to. Structurally the
 * observability module's `Metrics.inc`, declared here because the pipeline
 * does not depend on that module. Recording never throws.
 */
export interface HandlerMetrics {
  inc(name: string, labels?: Readonly<Record<string, string>>, value?: number): void;
}

/**
 * Everything a pipeline handler may touch, as interfaces. Composition code
 * builds one bundle per worker process; tests build it from the in-memory
 * fakes. A handler takes nothing else: no global, no environment value, no
 * configuration file, and no memory shared with another job.
 *
 * Handlers continue a thread by returning follow-up jobs with their outcome
 * (stored with the ending in one write), so the bundle carries no `enqueue`.
 */
export interface HandlerDeps {
  /**
   * The code host per forge id, already wrapped by the forge write guard
   * (`guardWrites`), so shadow mode and "off" hold for every write. Every
   * fact a handler acts on is read from it, fresh.
   */
  readonly forges: ForgeRegistry;
  /**
   * Queue reads and the supersede of queued work; never `enqueue` (see above).
   * `enqueueIfIdle` is for `reconcile.repo` alone, which must know whether the
   * job was taken, and stores with it that the commit was planned.
   */
  readonly jobs: Pick<JobStore, "list" | "get" | "supersedeQueued" | "enqueueIfIdle">;
  readonly threads: ThreadStore;
  /** Idempotency of every side effect. Forge writes go through `effect()`, never `effects.once` directly. */
  readonly effects: EffectLedger;
  readonly waits: WaitStore;
  readonly holds: HoldStore;
  readonly optIns: OptInStore;
  readonly limitGrants: LimitGrantStore;
  readonly audit: AuditStore;
  /** What shadow mode would have decided, for the operator. No handler reads it. */
  readonly shadowDecisions: ShadowDecisionStore;
  /**
   * What Hail remembers of the issues it builds, for jobs about a pull
   * request. It needs only Postgres, so every worker has it: one without
   * agents must know a pull request that Hail built as well.
   */
  readonly builds: Pick<BuildItemStore, "begun" | "byPullNumber">;
  readonly commandSpend: CommandSpendStore;
  readonly commandConsent: CommandConsentStore;
  /** The live permission lookup of a forge, or undefined where the adapter has none (grants nothing). */
  permissions(forgeId: string): PermissionLookup | undefined;
  /** Reads consent fresh. Never throws: every failure is "no consent". */
  readonly readConsent: ConsentReader;
  /**
   * The ownership seam: `allowed` only when this installation holds the
   * repository's ownership lease and its routing says live or shadow, read
   * now. `epoch` is the lease's fencing epoch (it rises on every takeover).
   * Asked first by every handler and again immediately before every side
   * effect; a rejection, a throw or a changed epoch is "not allowed".
   */
  mayAct(repo: RepoRef): Promise<OwnershipGrant>;
  /**
   * Whether the repository's mode, read now, still allows what the running
   * job was told when it began. False after a person switched the repository
   * off, took it out of the configuration file or down to shadow mode.
   */
  modeHolds(repo: RepoRef): Promise<boolean>;
  /** The resolved settings of a repository, or null when it is not configured (nothing is done). */
  settingsFor(repo: RepoRef): RepoSettings | null;
  /** Which review stages the repository runs. */
  stages(repo: RepoRef): StagePolicy;
  /** Bounds every loop: asked before each review or fix round is enqueued. */
  loopGovernor(question: LoopQuestion): Promise<LoopVerdict>;
  /** The bot's own accounts on a forge, for the self-event rule and for proving a comment is the bot's. */
  self(forgeId: string): SelfIdentity;
  readonly clock: Clock;
  readonly log: Logger;
  readonly metrics: HandlerMetrics;
  // ---- agent-step dependencies (review and fix handlers) are added below this line ----
  /** What the review and fix handlers need to run an agent: runners, budgets, checkouts, the verdict log. */
  readonly agentStep: AgentStepPorts;
  /** What the external review, the gate and the merge decide from: reviewer chains, the composed gate, its fact sources. */
  readonly mergeStep: MergeStepPorts;
}
