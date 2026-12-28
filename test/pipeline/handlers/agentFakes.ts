/**
 * In-memory stand-ins for what the review and fix handlers need to run an
 * agent: runners, a scripted executor, the verdict log, step counters, a
 * budget ledger, checkouts. No database, no process, no model.
 */
import type {
  AgentRunEnd,
  BudgetReserveResult,
  BudgetSubject,
  NewAgentRun,
  UsageAmount,
  VerdictLog,
  VerdictRecord,
} from "../../../src/core/types.js";
import type { ReviewThread } from "../../../src/forge/types.js";
import type {
  CheckRun,
  ProvingTest,
  FixCheckout,
  FixPushOutcome,
  FailingCheck,
  FixSettings,
  PreparedCheckout,
  PreserveOutcome,
} from "../../../src/pipeline/handlers/fixPorts.js";
import { measureChange } from "../../../src/pipeline/limits/measure.js";
import type { ChangeMeasure } from "../../../src/pipeline/limits/sizeTypes.js";
import type {
  BaseChangeLimits,
  BaseChanges,
  TakenName,
  AgentAccount,
  AgentRepoSettings,
  AgentStepPorts,
  Checkout,
  CheckoutRequest,
  FileAtCommit,
  NoncedRunRequest,
  ReadingRefusal,
  RoleSettings,
  TrustedInstructions,
  StepLedger,
  UnpushedCheckout,
  UnpushedCheckoutRequest,
} from "../../../src/pipeline/handlers/ports.js";
import type {
  BaseMergeOutcome,
  HeadElsewhere,
  SyncCheckout,
  SyncSettings,
  SyncStepPorts,
} from "../../../src/pipeline/handlers/syncPorts.js";
import type { FixClaimObservation } from "../../../src/pipeline/protocol/claims.js";
import { MemoryConflictTries } from "../../fakes/memoryConflictTries.js";
import { formatResultBlock } from "../../../src/pipeline/protocol/parse.js";
import { diffHash } from "../../../src/pipeline/handlers/reviewedBase.js";
import type { StepKey } from "../../../src/pipeline/stepBudget.js";
import { stepKey } from "../../../src/pipeline/stepBudget.js";
import type {
  AuthMode,
  Enforcement,
  FailureClass,
  InProcessRunner,
  RunResult,
  Runner,
  RunnerRegistry,
} from "../../../src/runners/types.js";
import { EMPTY_ALLOW_LIST } from "../../../src/security/allowList.js";
import { decidePush } from "../../../src/security/gate.js";
import { scanDiff } from "../../../src/security/scan.js";
import { SecretValueRegistry } from "../../../src/secrets/registry.js";
import { assertMayLeave, assertMaySend } from "../../../src/util/sendCheck.js";
import { FakeBreakerStore } from "../../fakes/breakerStore.js";

export const REVIEWER_TEMPLATE =
  "# Role: reviewer\n\nReview the change and end with one result block.";
export const FIXER_TEMPLATE = "# Role: fixer\n\nAnswer the findings and end with one result block.";

const USAGE: UsageAmount = { inputTokens: 1_000, outputTokens: 200, estimated: false };

/** A runner that is never actually run: the scripted agent answers for it. */
export function fakeRunner(
  id: string,
  options: {
    readonly readOnly?: Enforcement | null;
    readonly write?: Enforcement | null;
    readonly needsTrustedRepoConfig?: boolean;
    readonly local?: boolean;
  } = {},
): InProcessRunner {
  const readOnly = options.readOnly === undefined ? "sandboxed" : options.readOnly;
  const write = options.write === undefined ? "sandboxed" : options.write;
  return {
    id,
    family: "in-process",
    profiles: {
      ...(readOnly === null ? {} : { "read-only": readOnly }),
      ...(write === null ? {} : { "workspace-write": write }),
    },
    authModes: ["api-key"],
    defaults: { model: `${id}-model` },
    local: options.local ?? false,
    ...(options.needsTrustedRepoConfig === true ? { requiresTrustedRepoConfig: ["api-key"] } : {}),
    run: () => Promise.reject(new Error("the fake runner is driven by the scripted agent")),
    classify: () => ({ class: "failed" }),
  };
}

/** What a scripted step returns: the final answer and anything else to override. */
export type ScriptedStep = (
  runner: Runner,
  request: NoncedRunRequest,
) => Partial<RunResult> | Promise<Partial<RunResult>>;

/** A step that answers with a valid result block carrying the run's own nonce. */
export function answer(value: (request: NoncedRunRequest) => unknown): ScriptedStep {
  return (_runner, request) => ({
    finalMessage: `Done.\n\n${formatResultBlock(value(request), request.resultNonce)}\n`,
  });
}

/** A step whose run fails with a classified failure. */
export function fails(failureClass: FailureClass, resetAt?: Date): ScriptedStep {
  return () => ({
    ok: false,
    failure: { class: failureClass, ...(resetAt === undefined ? {} : { resetAt }) },
    finalMessage: "",
  });
}

/** The scripted stand-in for the agent executor. Steps are consumed in order. */
export class ScriptedAgents {
  readonly calls: { readonly runner: string; readonly request: NoncedRunRequest }[] = [];
  private readonly steps: ScriptedStep[] = [];

  script(...steps: ScriptedStep[]): void {
    this.steps.push(...steps);
  }

  async run(runner: Runner, request: NoncedRunRequest): Promise<RunResult> {
    this.calls.push({ runner: runner.id, request });
    const step = this.steps.shift();
    if (step === undefined) throw new Error("the agent was run more often than the test scripted");
    const patch = await step(runner, request);
    return {
      runId: request.runId,
      runner: runner.id,
      role: request.role,
      profile: request.profile,
      model: request.model ?? null,
      ok: true,
      failure: { class: "none" },
      exitCode: 0,
      finalMessage: "",
      durationMs: 1_000,
      timedOut: false,
      idleKilled: false,
      postFinalKilled: false,
      usage: USAGE,
      ...(request.headSha === undefined ? {} : { headSha: request.headSha }),
      ...patch,
    };
  }
}

/** An append-only verdict log in memory. */
export class MemoryVerdictLog implements VerdictLog {
  readonly rows: VerdictRecord[] = [];
  constructor(private readonly now: () => Date) {}

  record(verdict: Omit<VerdictRecord, "recordedAt" | "seq">): Promise<void> {
    this.rows.push({ ...verdict, recordedAt: this.now(), seq: this.rows.length + 1 });
    return Promise.resolve();
  }
  atHead(threadKey: string, headSha: string): Promise<VerdictRecord[]> {
    const newest = new Map<string, VerdictRecord>();
    for (const row of this.rows) {
      if (row.threadKey === threadKey && row.headSha === headSha) newest.set(row.source, row);
    }
    return Promise.resolve([...newest.values()]);
  }
  latest(threadKey: string, source: string): Promise<VerdictRecord | null> {
    const rows = this.rows.filter((row) => row.threadKey === threadKey && row.source === source);
    return Promise.resolve(rows.at(-1) ?? null);
  }
  history(threadKey: string, source?: string): Promise<VerdictRecord[]> {
    return Promise.resolve(
      this.rows.filter(
        (row) => row.threadKey === threadKey && (source === undefined || row.source === source),
      ),
    );
  }
}

/** Step counters in memory. */
export class MemorySteps implements StepLedger {
  private readonly counts = new Map<string, { key: StepKey; count: number }>();

  read(key: StepKey): Promise<number> {
    return Promise.resolve(this.counts.get(stepKey(key))?.count ?? 0);
  }
  spend(key: StepKey): Promise<number> {
    const entry = this.counts.get(stepKey(key)) ?? { key, count: 0 };
    entry.count += 1;
    this.counts.set(stepKey(key), entry);
    return Promise.resolve(entry.count);
  }
  byHead(threadKey: string, step: string): Promise<Readonly<Record<string, number>>> {
    const byHead: Record<string, number> = {};
    for (const { key, count } of this.counts.values()) {
      if (key.threadKey === threadKey && key.step === step) byHead[key.headSha] = count;
    }
    return Promise.resolve(byHead);
  }
  forgive(key: StepKey): Promise<void> {
    this.counts.delete(stepKey(key));
    return Promise.resolve();
  }
}

/** A budget ledger whose answers a test switches. */
export class SwitchBudget {
  refuse = false;
  settleReturns = true;
  readonly reserved: BudgetSubject[] = [];
  readonly settled: { readonly id: string; readonly actual: UsageAmount }[] = [];
  readonly released: string[] = [];
  private readonly now: () => Date;

  constructor(now: () => Date) {
    this.now = now;
  }

  reserve(subject: BudgetSubject, estimate: UsageAmount): Promise<BudgetReserveResult> {
    if (this.refuse) {
      return Promise.resolve({
        ok: false,
        status: {
          limit: {
            scope: "thread",
            scopeId: subject.threadKey,
            window: { kind: "per_pr" },
            unit: "tokens",
            limit: 1_000,
            softRatio: 0.8,
          },
          used: 1_000,
          level: "exhausted",
          resetsAt: null,
        },
      });
    }
    this.reserved.push(subject);
    return Promise.resolve({
      ok: true,
      reservation: {
        id: `res-${subject.runId}`,
        runId: subject.runId,
        estimate,
        expiresAt: new Date(this.now().getTime() + 3_600_000),
      },
    });
  }
  settle(reservationId: string, actual: UsageAmount): Promise<boolean> {
    this.settled.push({ id: reservationId, actual });
    return Promise.resolve(this.settleReturns);
  }
  release(reservationId: string): Promise<void> {
    this.released.push(reservationId);
    return Promise.resolve();
  }
}

/** Host-git reads for a fake checkout. A missing key is absent. */
function blobReads(
  blobs: ReadonlyMap<string, string>,
  mergeBase: () => string,
): Pick<Checkout, "readAt" | "blobAt" | "mergeBase"> {
  const readAt = (commit: string, path: string): Promise<FileAtCommit> => {
    const text = blobs.get(`${commit}\0${path}`);
    if (text === undefined) return Promise.resolve({ kind: "absent" });
    return Promise.resolve({ kind: "text", text });
  };
  return {
    readAt,
    blobAt: async (commit, path) => {
      const read = await readAt(commit, path);
      return read.kind === "text" ? diffHash(read.text) : null;
    },
    mergeBase: () => Promise.resolve(mergeBase()),
  };
}

/** Checkouts that exist only as counters. */
export class FakeCheckouts {
  readonly acquired: CheckoutRequest[] = [];
  released = 0;
  /** File text keyed by commit and path. Unset: the path is absent at that commit. */
  readonly blobs = new Map<string, string>();
  /** What `mergeBase` answers until a test names a commit. */
  mergeBaseSha = "unknown";
  /** For each release: whether a process was left in the checkout. */
  readonly left: boolean[] = [];
  failWith: Error | null = null;
  /** The commits in the history of every checked out head. */
  history: readonly string[] = [];
  /** What the base did to the files of the change, and the limits each review asked with. */
  baseChanges: BaseChanges | "unknown" | null = null;
  readonly baseLimits: BaseChangeLimits[] = [];
  baseFailure: Error | null = null;
  taken: readonly TakenName[] = [];
  /** Set: `takenNames` fails with it. */
  takenError: Error | null = null;

  acquire(request: CheckoutRequest): Promise<Checkout> {
    if (this.failWith !== null) return Promise.reject(this.failWith);
    this.acquired.push(request);
    return Promise.resolve({
      cwd: `checkout-${String(this.acquired.length)}`,
      scratchDir: `scratch-${String(this.acquired.length)}`,
      contains: (sha) => Promise.resolve(this.history.includes(sha)),
      takenNames: () =>
        this.takenError === null ? Promise.resolve(this.taken) : Promise.reject(this.takenError),
      baseChanges: (limits) => {
        this.baseLimits.push(limits);
        if (this.baseFailure !== null) return Promise.reject(this.baseFailure);
        return Promise.resolve(this.baseChanges);
      },
      ...blobReads(this.blobs, () => this.mergeBaseSha),
      workspaceId: `res-${String(this.acquired.length)}`,
      release: ({ processLeft = false } = {}) => {
        this.released += 1;
        this.left.push(processLeft);
        return Promise.resolve();
      },
    });
  }
}

const VERIFIED: FixClaimObservation = {
  shaOnBranch: true,
  testExists: true,
  run: { kind: "passed", testsRun: 3, failedBefore: true },
};

/** The commits of shadow mode, by id. A commit that is not here is gone. */
export class FakeUnpushedCheckouts {
  readonly acquired: UnpushedCheckoutRequest[] = [];
  readonly commits = new Map<string, Pick<UnpushedCheckout, "files" | "diff">>();
  released = 0;
  baseChanges: BaseChanges | null = null;
  private readonly fixes: FakeFixCheckouts;

  constructor(fixes: FakeFixCheckouts) {
    this.fixes = fixes;
  }

  /** A fix checkout at a known commit; the commits it makes are the fix fake's. */
  async acquireFix(request: UnpushedCheckoutRequest) {
    const found = this.commits.get(request.commitSha);
    this.acquired.push(request);
    if (found === undefined) return null;
    return { ...(await this.fixes.acquire(request)), ...found, start: request.commitSha };
  }

  acquire(request: UnpushedCheckoutRequest): Promise<UnpushedCheckout | null> {
    this.acquired.push(request);
    const found = this.commits.get(request.commitSha);
    let held = found !== undefined;
    return Promise.resolve(
      found === undefined
        ? null
        : {
            contains: () => Promise.resolve(false),
            baseChanges: () => Promise.resolve(this.baseChanges),
            takenNames: () => Promise.resolve([]),
            ...blobReads(new Map(), () => "unknown"),
            ...{
              cwd: "unpushed-checkout",
              scratchDir: "unpushed-scratch",
              workspaceId: "res-2",
              ...found,
            },
            release: () => {
              if (held) this.released += 1;
              held = false;
              return Promise.resolve();
            },
          },
    );
  }
}

/** A change of so many lines in one file. */
const measureOf = (lines: number): ChangeMeasure =>
  measureChange(
    [{ path: "src/a.ts", addedLines: lines, deletedLines: 0 }],
    { lockfiles: [], excludedPaths: [] },
    { baseGeneratedPaths: [], manifestPaths: [], baseManifestPaths: [] },
  );

/**
 * What a real push asks after it has inspected the commits and before it records
 * that anything left. A dry run asks nothing: shadow mode never reaches the last check.
 */
export async function checkedSend(
  mode: "send" | "dry-run",
  duringInspect: () => void | Promise<void>,
): Promise<void> {
  await duringInspect();
  if (mode !== "send") return;
  await assertMaySend();
  await assertMayLeave();
}

/** The commit a fix starts from when the host merged the newest base into its checkout. */
export const BASE_MERGE = "ba5e".repeat(10);
const UP_TO_DATE = { kind: "up-to-date", baseSha: "b".repeat(40) } as const;

/** A checkout whose host git is a script. Every call is recorded in order. */
export class FakeFixCheckouts {
  /** What a checkout on the newest base came to. Null: the head already has it. */
  onBase: FixCheckout["onBase"] = null;
  /** The commits a checkout contains. */
  contained: readonly string[] = [];
  readonly acquired: CheckoutRequest[] = [];
  readonly calls: string[] = [];
  released = 0;
  /** For each release: whether a process was left in the checkout. */
  readonly left: boolean[] = [];
  /** What the diff of the agent's commits looks like. */
  diff = "diff --git a/src/widget.ts b/src/widget.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n";
  /** What `push` answers; a function is called at push time. */
  pushOutcome: FixPushOutcome | (() => FixPushOutcome) = { kind: "pushed", head: "", files: 1 };
  observation: FixClaimObservation | Error = VERIFIED;
  keepOutcome: "kept" | "too-large" = "kept";
  preserveOutcome: PreserveOutcome | Error = { kind: "saved", id: "patch-1", bytes: 120 };
  /** Called when the host pushes, so a test can move the forge's head as a real push would. */
  onPushed: (head: string) => void = () => undefined;
  /**
   * Git mode `sourceFile` reports for a `no-change`. A regular file unless a
   * test sets another. `null`: the path is missing. Not called otherwise.
   */
  sourceMode: string | null = "100644";
  /** When set, `sourceFile` rejects with this instead of reporting a mode. */
  sourceFault: Error | null = null;
  /** Modes by path. A path absent here uses `sourceMode`. */
  sourceModes: { readonly [path: string]: string | null } | null = null;
  /** What the checks answer, one per run; the last one stays. Not noted in `calls` while nothing is configured. */
  checkRuns: CheckRun[] = [{ kind: "none" }];
  /** The tests the last run of the checks was told prove the fixes. */
  proofs: readonly ProvingTest[] = [];
  /** The lines the round's commit changes. */
  changedLines = 10;
  /** The changed lines of the whole pull request with that commit. */
  pullLines = 10;
  /** Called while the checks run, for what a person does meanwhile. */
  duringChecks: (signal: AbortSignal) => void | Promise<void> = () => undefined;
  /** Called while the push inspects, before the send checks. */
  duringInspect: () => void | Promise<void> = () => undefined;
  /** Called while a push is under way, after the send checks have allowed it. */
  duringPush: () => void | Promise<void> = () => undefined;
  /** The commit each check and each push was asked for. */
  readonly commits: string[] = [];
  /**
   * Every commit a push brings, newest first. Null: the pushed head alone.
   * Not noted in `calls`: tests assert that list exactly.
   */
  brought: readonly string[] | null = null;
  /** What the setup makes of each checkout, in order; `ready` when nothing is left here. */
  readonly setups: PreparedCheckout[] = [];
  /** Called while the setup runs. */
  duringSetup: (signal: AbortSignal) => void | Promise<void> = () => undefined;
  private pushes = 0;

  acquire(request: CheckoutRequest): Promise<FixCheckout> {
    this.acquired.push(request);
    const merged = request.onNewestBase === true && this.onBase?.kind === "merged";
    const note = <T>(name: string, value: T | Error): Promise<T> => {
      this.calls.push(name);
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    };
    return Promise.resolve({
      start: merged ? BASE_MERGE : request.headSha,
      onBase: request.onNewestBase === true ? (this.onBase ?? UP_TO_DATE) : null,
      cwd: "checkout",
      scratchDir: "scratch",
      contains: (sha) => Promise.resolve(this.contained.includes(sha)),
      baseChanges: () => Promise.resolve(null),
      takenNames: () => Promise.resolve([]),
      ...blobReads(new Map(), () => "unknown"),
      workspaceId: "res-1",
      release: ({ processLeft = false } = {}) => {
        this.released += 1;
        this.left.push(processLeft);
        return Promise.resolve();
      },
      prepare: async (signal) => {
        await this.duringSetup(signal);
        signal.throwIfAborted();
        return this.setups.shift() ?? { kind: "ready" };
      },
      commitLeftovers: () => note("commitLeftovers", true),
      pendingDiff: () => note("pendingDiff", this.diff),
      measure: () =>
        Promise.resolve({
          round: measureOf(this.changedLines),
          pull: measureOf(this.pullLines),
        }),
      runChecks: async (commit, proofs, signal) => {
        this.commits.push(commit);
        this.proofs = proofs;
        const [next = { kind: "none" as const }, ...rest] = this.checkRuns;
        if (rest.length > 0) this.checkRuns = rest;
        if (next.kind !== "none") this.calls.push("runChecks");
        await this.duringChecks(signal);
        return next;
      },
      head: () => {
        const next = typeof this.pushOutcome === "function" ? null : this.pushOutcome;
        if (next?.kind === "nothing-to-push") {
          return Promise.resolve(merged ? BASE_MERGE : request.headSha);
        }
        const scripted = next?.kind === "pushed" ? next.head : "";
        return Promise.resolve(scripted === "" ? String(this.pushes + 1).repeat(40) : scripted);
      },
      broughtCommits: (_start, head) => Promise.resolve(this.brought ?? [head]),
      push: async (mode, commit) => {
        this.commits.push(commit);
        // Inspect first, then the two asks a live push makes, and only then record that it left.
        await checkedSend(mode, () => this.duringInspect());
        this.calls.push(`push:${mode}`);
        await this.duringPush();
        if (mode === "dry-run") {
          const scripted =
            typeof this.pushOutcome === "function" ? this.pushOutcome() : this.pushOutcome;
          return Promise.resolve(
            scripted.kind === "pushed"
              ? {
                  kind: "would-push" as const,
                  head: scripted.head === "" ? "f".repeat(40) : scripted.head,
                  files: scripted.files,
                }
              : scripted,
          );
        }
        this.pushes += 1;
        const scripted =
          typeof this.pushOutcome === "function" ? this.pushOutcome() : this.pushOutcome;
        const outcome =
          scripted.kind === "pushed" && scripted.head === ""
            ? { ...scripted, head: String(this.pushes).repeat(40) }
            : scripted;
        if (outcome.kind === "pushed") this.onPushed(outcome.head);
        return Promise.resolve(outcome);
      },
      keepCommit: () => note("keepCommit", this.keepOutcome),
      preserve: () => note("preserve", this.preserveOutcome),
      observeClaim: () => note("observeClaim", this.observation),
      sourceFile: (path: string) => {
        const listed = this.sourceModes?.[path];
        const mode = listed === undefined ? this.sourceMode : listed;
        return note("sourceFile", this.sourceFault ?? mode);
      },
    });
  }
}

/** Branch updates whose host git is a script. Every call is recorded in order. */
export class FakeSync implements SyncStepPorts {
  readonly calls: string[] = [];
  released = 0;
  settings: SyncSettings | null = {
    policy: "merge-base",
    requireUpToDate: true,
    maxAttempts: 3,
    backoffMs: 600_000,
  };
  /** The remote head is another commit than the one asked for. */
  elsewhere: HeadElsewhere | null = null;
  merged: BaseMergeOutcome = { kind: "merged", baseSha: "b".repeat(40), head: "e".repeat(40) };
  /** What a sent push answers; by default it arrives as the merged head. A function runs at push time. */
  pushOutcome: FixPushOutcome | (() => FixPushOutcome) | null = null;
  /** Called after the merge, so a test can change the world before the push. */
  onMerged: () => void = () => undefined;
  /** Called while the push inspects, before the send checks. */
  duringInspect: () => void | Promise<void> = () => undefined;
  /** Called after those checks have allowed the push, before it is treated as sent. */
  duringPush: () => void | Promise<void> = () => undefined;
  onPushed: (head: string) => void = () => undefined;

  settingsFor(): SyncSettings | null {
    return this.settings;
  }
  acquire(request: { readonly headSha: string }): Promise<SyncCheckout | HeadElsewhere> {
    this.calls.push(`acquire:${request.headSha}`);
    if (this.elsewhere !== null) return Promise.resolve(this.elsewhere);
    return Promise.resolve({
      release: () => {
        this.released += 1;
        return Promise.resolve();
      },
      mergeBase: () => {
        this.calls.push("mergeBase");
        this.onMerged();
        return Promise.resolve(this.merged);
      },
      push: async (mode) => {
        await checkedSend(mode, () => this.duringInspect());
        this.calls.push(`push:${mode}`);
        await this.duringPush();
        const head = this.merged.kind === "merged" ? this.merged.head : "";
        const scripted =
          typeof this.pushOutcome === "function" ? this.pushOutcome() : this.pushOutcome;
        if (scripted !== null) return Promise.resolve(scripted);
        if (mode === "dry-run") return Promise.resolve({ kind: "would-push", head, files: 0 });
        this.onPushed(head);
        return Promise.resolve({ kind: "pushed", head, files: 0 });
      },
    });
  }
}

/** Options for {@link createAgentFakes}. */
export interface AgentFakeOptions {
  readonly runners?: readonly InProcessRunner[];
  /** Runner ids of both roles, first choice first. Default: every runner, no failover. */
  readonly roleRunners?: readonly string[];
  readonly failover?: readonly string[];
  readonly minEnforcement?: Enforcement;
  /** How every agent gets its credential. Default: `api-key`. */
  readonly authMode?: AuthMode;
  readonly maxDataChars?: number;
  readonly advisoryFindings?: "fix" | "post-only";
  /** Default: `require`, as in the configuration. */
  readonly distinctFromFixer?: AgentRepoSettings["distinctFromFixer"];
  /** Default: `off`, so a test that is not about independence sees the lists as written. */
  readonly distinctFromReviewer?: FixSettings["distinctFromReviewer"];
  /** `rotate_every_rounds` of both roles. Default: no rotation. */
  readonly rotateEveryRounds?: number;
  /** The account of each runner; one that is not named shares none. */
  readonly accounts?: Readonly<Record<string, AgentAccount>>;
}

/** The agent-step ports of a handler bundle, with the fakes behind them for seeding and assertions. */
export interface AgentFakes {
  readonly ports: AgentStepPorts;
  /** What `ports.settingsFor` returns; null makes the repository have no agent settings. */
  settings: AgentRepoSettings | null;
  /** What `ports.fixSettingsFor` returns. */
  fixSettings: FixSettings | null;
  /** The required checks that fail, as `fixSettings.failingChecks` answers. */
  failingChecks: readonly FailingCheck[];
  /** The credentials the installation knows by value. */
  knownSecrets: SecretValueRegistry;
  /** What `ports.instructionsFor` returns. */
  instructions: TrustedInstructions;
  readonly agents: ScriptedAgents;
  readonly verdicts: MemoryVerdictLog;
  readonly steps: MemorySteps;
  readonly budget: SwitchBudget;
  readonly breakers: FakeBreakerStore;
  readonly checkouts: FakeCheckouts;
  readonly unpushedCheckouts: FakeUnpushedCheckouts;
  readonly fixCheckouts: FakeFixCheckouts;
  readonly sync: FakeSync;
  readonly runs: { readonly started: NewAgentRun[]; readonly finished: Map<string, AgentRunEnd> };
  /** Accounts without a free place. */
  readonly fullAccounts: Set<string>;
  /** Checkouts of the pull request that are still there. */
  leftCheckouts: number;
  /** What a look of `ports.readingLook` answers. */
  readingRefusal: ReadingRefusal | null;
  /** How many looks were taken: one for each job that starts agents. */
  looks: number;
  /** Provider exhaustions the handlers reported, as `runner:reason`. */
  readonly exhaustions: string[];
}

/** Builds the agent-step ports from in-memory fakes. One runner, `alpha`, unless told otherwise. */
export function createAgentFakes(now: () => Date, options: AgentFakeOptions = {}): AgentFakes {
  const runners = options.runners ?? [fakeRunner("alpha")];
  const registry: RunnerRegistry = {
    get: (id) => runners.find((runner) => runner.id === id),
    ids: () => runners.map((runner) => runner.id),
  };
  const role = (
    name: string,
    profile: "read-only" | "workspace-write",
    template: string,
  ): RoleSettings => ({
    assignment: {
      role: name,
      profile,
      runners: [...(options.roleRunners ?? runners.map((runner) => runner.id))],
      failover: [...(options.failover ?? [])],
      rotateEveryRounds: options.rotateEveryRounds ?? 0,
      ...(options.minEnforcement === undefined ? {} : { minEnforcement: options.minEnforcement }),
    },
    template,
    timeoutMs: 600_000,
    maxDataChars: options.maxDataChars ?? 40_000,
    estimate: { inputTokens: 2_000, outputTokens: 500, estimated: true },
  });
  const agents = new ScriptedAgents();
  const verdicts = new MemoryVerdictLog(now);
  const steps = new MemorySteps();
  const budget = new SwitchBudget(now);
  const breakers = new FakeBreakerStore(now);
  const checkouts = new FakeCheckouts();
  const fixCheckouts = new FakeFixCheckouts();
  const sync = new FakeSync();
  const unpushedCheckouts = new FakeUnpushedCheckouts(fixCheckouts);
  const runs: AgentFakes["runs"] = { started: [], finished: new Map() };
  const exhaustions: string[] = [];
  let nonces = 0;
  const fakes: AgentFakes = {
    settings: {
      review: role("review", "read-only", REVIEWER_TEMPLATE),
      baseChanges: { maxFiles: 20, maxLines: 200 },
      advisoryFindings: options.advisoryFindings ?? "post-only",
      fixSeverities: ["BLOCKER", "MAJOR"],
      distinctFromFixer: options.distinctFromFixer ?? "require",
      maxAutoRetries: 1,
    },
    fixSettings: {
      fix: role("fix", "workspace-write", FIXER_TEMPLATE),
      distinctFromReviewer: options.distinctFromReviewer ?? "off",
      scanPush: (diff) => decidePush(scanDiff(diff, EMPTY_ALLOW_LIST)),
      failingChecks: () => Promise.resolve(fakes.failingChecks),
      checkLog: { maxBytes: 32_768, locateSecrets: (text) => fakes.knownSecrets.spans(text) },
      ...{ mergesBase: true, maxQueueRepairs: 2 },
      claimPolicy: { requireTest: false, requireFailFirst: false },
      mayResolveThread: (thread: ReviewThread) => thread.author?.login !== "external-reviewer",
      decideFirst: { enabled: false, models: [], timeoutMs: 600_000, template: "Decide.\n" },
    },
    failingChecks: [],
    knownSecrets: new SecretValueRegistry(),
    instructions: { specLines: [] },
    agents,
    verdicts,
    steps,
    budget,
    breakers,
    checkouts,
    unpushedCheckouts,
    fixCheckouts,
    sync,
    runs,
    fullAccounts: new Set(),
    leftCheckouts: 0,
    readingRefusal: null,
    looks: 0,
    exhaustions,
    ports: {
      settingsFor: () => fakes.settings,
      fixSettingsFor: () => fakes.fixSettings,
      instructionsFor: () => Promise.resolve(fakes.instructions),
      steps,
      verdicts,
      budget,
      breakers,
      runners: registry,
      runnerAuth: () => ({ mode: options.authMode ?? "api-key" }),
      onExhaustion: async (event) => {
        // The real policy is tested in test/cli/compose/budgetPause.test.ts; here a budget stops.
        if (event.kind !== "provider") return false;
        exhaustions.push(`${event.runner}:${event.reason}`);
        await breakers.open({
          scope: "runner",
          scopeId: event.runner,
          reason: event.reason,
          until: event.resetAt ?? null,
          nextProbeAt: null,
          detail: {},
        });
        return true;
      },
      accountOf: (id) => options.accounts?.[id] ?? null,
      leftCheckouts: () => Promise.resolve(fakes.leftCheckouts),
      readingLook: () => {
        fakes.looks += 1;
        return () => Promise.resolve(fakes.readingRefusal);
      },
      runs: {
        startWithin: async (run, { account }) =>
          fakes.fullAccounts.has(account) ? null : fakes.ports.runs.start(run),
        start: (run) => {
          runs.started.push(run);
          const at = now();
          return Promise.resolve({
            ...run,
            id: `run-${String(runs.started.length)}`,
            pid: null,
            state: "starting",
            startedAt: at,
            heartbeatAt: at,
            ...{ lastActivityAt: null, tool: null, idleLimitMs: null, ended: null },
            finishedAt: null,
            exitCode: null,
            failure: null,
          });
        },
        finish: (runId, end) => {
          runs.finished.set(runId, end);
          return Promise.resolve();
        },
      },
      agents,
      checkouts,
      unpushedCheckouts,
      fixCheckouts,
      sync,
      // Conflicts are left to a person; the tests of the resolver bring their own ports.
      conflicts: {
        resolverFor: () => null,
        tries: new MemoryConflictTries(),
        acquire: () => Promise.reject(new Error("no checkout for a conflict in this world")),
      },
      hostName: "test-host",
      transcriptFor: ({ threadKey, role }) => `/host/transcripts/${threadKey}/${role}.log`,
      newNonce: () => {
        nonces += 1;
        return `nonce-${String(nonces).padStart(12, "0")}`;
      },
    },
  };
  return fakes;
}
