import { TransientError } from "../../core/types.js";
import type { BudgetStatus, HandlerContext } from "../../core/types.js";
import { RateLimited, currentChecks, isHostError } from "../../forge/types.js";
import type {
  BotAccounts,
  ChangedFile,
  CheckRun,
  Mergeability,
  PullRequest,
  RepoRef,
  ReviewThread,
} from "../../forge/types.js";
import type { JsonValue } from "../../core/types/json.js";
import { toReadableConsent } from "../consent/index.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { Gate } from "../gate/evaluate.js";
import { BASE_LOSS_ACCEPTED_EFFECT } from "../gate/lostBase.js";
import type { AcceptedLoss } from "../gate/lostBase.js";
import { blockingThreads, namedFix } from "../gate/threadAnswers.js";
import type { ChecksInput, GateInputs, ScanInput, VerifiedFixInput } from "../gate/inputs.js";
import type { MergeCapabilities, MergeConfig } from "../merge/types.js";
import type { RerunSettings } from "../merge/rerun.js";
import type { MergeLineStore } from "../ordering/line.js";
import type { MergeOrder } from "../ordering/turn.js";
import { rateLimited, readable, unreadable } from "../types.js";
import type { BodyTrust, Notice, PrSnapshot, Readable, Unread } from "../types.js";

import { readChangeRequests } from "./changeRequests.js";
import { approverRoles, ROLES_NOT_ASKED } from "./accountRole.js";
import { comparedBase, readBase } from "./baseFacts.js";
import type { Scope } from "./common.js";
import { readActivity, readChain } from "./externalChain.js";
import { readMergeability } from "./baseDrift.js";
import { readBuildOpen } from "./buildOpen.js";
import { seated } from "./externalSeat.js";
import { afterMove, baseMove } from "./baseMoved.js";
import { baseChange } from "./baseSeen.js";
import { requestsThatStart } from "./requestStart.js";
import { reviewAtHead } from "./reviewAtHead.js";
import type { HandlerDeps } from "./deps.js";
import type { CheckLogSettings, FailingCheck } from "./fixPorts.js";
import { describeHolds, holdsInForce } from "./holds.js";
import { pendingOf, readNewComments } from "./newComments.js";
import { activeStops } from "./stops.js";
import type { NewComments } from "./newComments.js";
import { isShadowRow } from "./effect.js";
import { readScans } from "./scan.js";
import type { ScanFacts, ScanReading } from "./scan.js";
import type { UnpushedVulnSource } from "./shadowVulns.js";
import { headSince } from "./stageKit.js";
import type { StageDeps } from "./stageKit.js";
import { mayPassThreads, strangersThreads } from "./threadAccess.js";
import { openRemarksOf, readSettledReplies } from "./threadRecord.js";
import { readObjections } from "./threadVoices.js";
import { isFixVerified } from "./verifiedFix.js";

/**
 * The gate of one repository, built by composition: ONE predicate list (the
 * universal predicates, the policy plugins' and the optional rules', composed
 * outside the pipeline) bound to the gate settings with `gateForMerge`, plus
 * the merge policy. The gate handler and the merge executor use the same
 * object, so the merge re-checks exactly what the gate evaluated.
 */
export interface GateSetup {
  readonly gate: Gate;
  readonly merge: MergeConfig;
  readonly capabilities: MergeCapabilities;
  /** How overlapping pull requests take turns. Absent: not at all. */
  readonly order?: MergeOrder;
  /**
   * What the advisory rules have to say about this snapshot. An advisory
   * never blocks; the gate handler posts each once per (reason, head).
   */
  advisories?(snapshot: PrSnapshot): readonly GateAdvisory[];
  /** Rewrites a stop notice with the repository's notice templates (rule wording, plugin templates). */
  notice?(notice: Notice): Notice;
}

/**
 * One advisory finding of an optional rule, in fixed wording.
 * `what`, `why` and `actions` are never pull request text, unless `untrusted`
 * is set: then they may be, and they are guarded as such before the marker.
 */
export interface GateAdvisory {
  /** Stable lowercase reason; the advisory is posted once per (`reason`, `head`). */
  readonly reason: string;
  /** What it is posted once for instead of the head. Fixed by Hail, never pull request text. */
  readonly once?: string;
  readonly head: string;
  readonly what: string;
  readonly why: string;
  readonly actions: readonly string[];
  /** Paths, lines or a reason from the pull request. Guarded before the host marker. */
  readonly untrusted?: boolean;
}

/**
 * What the optional rules read besides the snapshot, for one head. The
 * commit and waiver records are the policy module's own types; the pipeline
 * only carries them from the injected readers to the composed gate.
 *
 * Invariant: every member was read for `head`; a reader that failed or is
 * not wired is `unreadable`, which a required rule treats as a wait and a
 * waiver check as "not waived". Nothing here is ever defaulted to empty.
 */
export interface GateRuleFacts {
  readonly head: string;
  readonly files: Readable<readonly ChangedFile[]>;
  readonly commits: Readable<readonly unknown[]>;
  readonly waivers: Readable<readonly unknown[]>;
  /**
   * Whether the change touches a script that CI calls ({@link ScanReading}).
   * Absent: nobody looked, which is never "no".
   */
  readonly scripts?: ScanInput;
}

/** One check at a queue commit, including one that passed. Never a workflow run's conclusion. */
export interface QueueCheckView {
  readonly name: string;
  /** `CheckRun.sourceId`: who produced it. */
  readonly sourceId?: string;
  readonly state: "passed" | "failed" | "cancelled" | "pending";
}

/** The checks at a commit a merge queue built. */
export interface QueueChecks {
  /** Those that failed or ran out of time. A cancelled one has not failed. */
  readonly failed: readonly FailingCheck[];
  /** Whether any check there has not finished. */
  readonly running: boolean;
  /**
   * Every check at the commit whose own result can be named. Absent when the
   * reader cannot say, which a comparison with a parent commit treats as unreadable.
   */
  readonly checks?: readonly QueueCheckView[];
}

/**
 * Results other modules compute, read through composition. Each call reads
 * now; none may answer from a cache kept across jobs. A source reports a
 * failure in its answer (`unreadable`) where the type allows and otherwise
 * throws, which fails closed.
 */
export interface GateFactSources {
  /** The checks module's verdict for the pull request's head, from the checks read just now. */
  checks(pr: PullRequest, runs: Readable<readonly CheckRun[]>): Promise<ChecksInput>;
  /**
   * The stored scan outcomes for the head, bound to the head, the base and the
   * scanner settings. The one read that answers from what an earlier job
   * stored. It scans nothing: a missing result is `pending`.
   */
  scans(pr: PullRequest): Promise<ScanReading>;
  /**
   * Makes and stores what is missing, for `run.scan` only: it needs a
   * workspace and can take minutes. `job` owns what it creates, and its
   * signal stops it.
   */
  runScans(
    pr: PullRequest,
    job: { readonly threadKey: string; readonly jobId: string; readonly signal: AbortSignal },
  ): Promise<ScanReading>;
  /** The vulnerability check of a stored fix of shadow mode. Absent: nobody can run it, and the gate says so. */
  readonly unpushedVulns?: UnpushedVulnSource;
  /** The budgets covering the thread and whether one of them stops it. */
  budget(threadKey: string): Promise<{ stopped: boolean; statuses: readonly BudgetStatus[] }>;
  /** Trust of the pull request body by its last editor, with its `Spec:` lines. The gate reads the holds itself. */
  body(pr: PullRequest): Promise<Omit<BodyTrust, "holds">>;
  /**
   * Whether anything configured for the repository can ask for a human
   * approval. False saves reading the roles of approvers. Absent: true.
   */
  asksForApproval?(repo: RepoRef): boolean;
  /**
   * Whether a rule that is on for the repository judges the changed files or
   * the commits. False saves reading them. Absent: true.
   */
  rulesRead?(repo: RepoRef, need: "files" | "commits"): boolean;
  /**
   * Whether a merge in the repository needs a branch that contains the latest
   * commit of its base. False saves asking the code host. Absent: true.
   */
  needsUpToDate?(repo: RepoRef): boolean;
  /** The branches Hail merges into besides the default branch, by exact name. */
  baseBranches(repo: RepoRef): readonly string[];
  /** Stable account ids whose reply answers a review thread. */
  trustedIds(repo: RepoRef): readonly string[];
  /** Hail and the other bots the installation lists. None of them counts as a person. */
  bots(repo: RepoRef): BotAccounts;
  /** The commits of the pull request at its head, for the optional rules. Absent: unreadable. */
  ruleCommits?(pr: PullRequest, threadKey: string): Promise<readonly unknown[]>;
  /** The rule waivers in force for the thread at `head`. Absent: unreadable, so nothing counts as waived. */
  ruleWaivers?(threadKey: string, head: string): Promise<readonly unknown[]>;
  /** True when the title's last editor is trusted; only then may it appear in a commit message. Absent: not trusted. */
  titleTrusted?(pr: PullRequest): Promise<boolean>;
  /**
   * The checks that failed on a commit a merge queue built, which is not the
   * head of a pull request. Throws when they cannot be read, or none reported
   * there. Absent: nobody can say, and the notice of an eviction says so.
   */
  queueChecks?(repo: RepoRef, commit: string, baseBranch: string): Promise<QueueChecks>;
  /** The bounds for running such checks again. Absent: they are never run again. */
  queueRerun?(repo: RepoRef): Pick<RerunSettings, "maxRounds" | "waitMs">;
  /** How the output of such a check is read. Absent: only the names are known. */
  checkLog?(repo: RepoRef): CheckLogSettings;
  /** The operator's global stop for merges. */
  killSwitch(): Promise<boolean>;
}

/**
 * The external-review, gate and merge dependencies of the handler bundle,
 * which carries them as its `mergeStep` member. The verdict log is not among
 * them: there is one, `agentStep.verdicts`.
 */
export type MergeStepPorts = Pick<
  GateDeps,
  "externalReview" | "agentReviews" | "gateFor" | "facts" | "mergeLine"
>;

/** The bundle the stage handlers take, from the one every handler is built from. */
export function gateDepsOf(deps: HandlerDeps): GateDeps {
  return { ...deps, ...deps.mergeStep, verdicts: deps.agentStep.verdicts };
}

/** The stage bundle plus what the gate and the merge decide from. */
export interface GateDeps extends StageDeps {
  /**
   * The gate of a repository for ONE decision, or null when none is
   * configured. Called anew for every evaluation, the merge-point recheck
   * included, with the rule facts read for that decision, so the optional
   * rules' predicates are rebuilt on fresh facts each time.
   */
  gateFor(repo: RepoRef, rules: GateRuleFacts): GateSetup | null;
  readonly facts: GateFactSources;
  /** The pull requests that are ready to merge. Absent: nobody waits for a turn. */
  readonly mergeLine?: MergeLineStore;
}

/**
 * Runs one read and says how it went. A rate limit keeps its reset time, a
 * transient failure propagates (the job is retried with backoff), and any
 * other failure is `unreadable`, which every predicate has a stated meaning
 * for. A failed read is never turned into a default value.
 */
export async function attempt<T>(read: () => Promise<T>): Promise<Readable<T>> {
  try {
    return readable(await read());
  } catch (error) {
    if (error instanceof RateLimited) return rateLimited(error.resetAt);
    if (isHostError(error, "rate_limited")) return rateLimited();
    if (isHostError(error, "transient")) throw error;
    return unreadable("unreadable", error instanceof Error ? error.name : "error");
  }
}

/**
 * What is known about the scans when they may not be looked up: nothing. Under
 * a rate limit nobody knows yet whether they may, so there is no result yet.
 */
function noScans(head: string, limited = false): ScanFacts {
  const scan = { head, outcome: limited ? "pending" : "unreadable" } as const;
  return { secrets: scan, vulnerabilities: scan, ask: null };
}

function failed(read: Readable<unknown>): Unread {
  if (read.ok) throw new TypeError("a readable value is not a failed read");
  return read;
}

/**
 * Which fixes named by the bot's own "Fixed in <sha>" replies the host
 * verified, each with its thread. Undefined when the threads are unreadable.
 *
 * `reviewed` says whether the gate requires a review at the head. Without one
 * a fix measured on another head cannot count, so its history is not read.
 *
 * Invariant: a look-up that failed is a retry, never "not verified": that
 * would refute a true fix reply and stop the pull request.
 */
async function readVerifiedFixes(
  deps: GateDeps,
  ctx: Pick<HandlerContext, "job" | "signal">,
  scope: Scope,
  pull: PullRequest,
  threads: Readable<readonly ReviewThread[]>,
  known: GateInputs["replyAuthors"],
  reviewed: boolean,
  history: Map<string, boolean>,
): Promise<GateInputs["replyAuthors"]["verifiedFixes"]> {
  if (!threads.ok || known.botId === null) return undefined;
  const verified: VerifiedFixInput[] = [];
  for (const thread of threads.value) {
    const named = thread.replies.flatMap((reply) =>
      reply.author?.id === known.botId ? [namedFix(reply.body)] : [],
    );
    for (const sha of new Set(named)) {
      if (sha === null) continue;
      const fix = { thread: thread.id, sha };
      // Whether one commit contains another never changes: found once for this head is enough.
      const before = known.verifiedFixes?.find(
        (one) => one.thread === fix.thread && one.sha === sha,
      );
      try {
        const at =
          before?.at ?? (await isFixVerified(deps, ctx, scope, pull, fix, reviewed, history));
        if (at !== null) verified.push({ ...fix, at });
      } catch (error) {
        if (error instanceof RateLimited || ctx.signal.aborted) throw error;
        throw new TransientError("a verified fix could not be looked up", { cause: error });
      }
    }
  }
  return verified;
}

/** Whether one of two facts is true: null when neither is known to be and one could not be read. Pure. */
function anyOf(a: Readable<boolean>, b: Readable<boolean>): boolean | null {
  if ((a.ok && a.value) || (b.ok && b.value)) return true;
  return a.ok && b.ok ? false : null;
}

/** The threads that would block the merge and that it passes over, or undefined when none may be passed over here. */
async function readPassedThreads(
  deps: GateDeps,
  scope: Scope,
  threads: Readable<readonly ReviewThread[]>,
  { hostRules }: ChecksInput,
  by: GateInputs["replyAuthors"],
  reviewed: boolean,
): Promise<readonly ReviewThread[] | undefined> {
  if (!threads.ok || !mayPassThreads(scope, hostRules)) return undefined;
  const { open, silent } = blockingThreads(threads.value, by, reviewed);
  return strangersThreads(deps, scope, [...open, ...silent]);
}

/** Everything one gate decision uses, read in one pass. */
export interface GateFacts {
  readonly snapshot: PrSnapshot;
  /** `waitingSince` is null here; the handler fills it from its own record of the wait. */
  readonly inputs: GateInputs;
  /** The optional rules' facts for the head read here. */
  readonly rules: GateRuleFacts;
  /** What is behind `inputs.secrets` and `inputs.vulnerabilities`, and the scan to ask for. */
  readonly scans: ScanFacts;
  /** What is behind `inputs.newComments`, with the jobs to queue. Null when it was not read. */
  readonly newComments: NewComments | null;
  /** Which commits this head has in its history, yes or no, as far as this job looked it up. */
  readonly history?: ReadonlyMap<string, boolean>;
  /**
   * Whether a person switched Hail off here with a comment, handled or not,
   * and no later opt-in answered it.
   * Null when that could not be read. Without consent it is only asked where
   * a merge queue may wait for Hail's own check, and is false elsewhere.
   */
  readonly off: boolean | null;
}

const stringsOf = (value: JsonValue | undefined): string[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;

/**
 * Acceptances that still stand for this pull request. A live row always
 * counts. A shadow row counts only while nothing is sent. A list that cannot
 * be read is a retry, never "nobody accepted".
 */
async function acceptedLosses(
  deps: GateDeps,
  scope: Scope,
  threadKey: string,
): Promise<AcceptedLoss[]> {
  let rows;
  try {
    rows = await deps.effects.list(BASE_LOSS_ACCEPTED_EFFECT, { threadKey });
  } catch (error) {
    if (error instanceof RateLimited || isHostError(error, "rate_limited")) throw error;
    throw new TransientError("acceptances of a lost base change could not be read", {
      cause: error,
    });
  }
  const live = writeModeOf(scope.host, scope.repo) === "live";
  const byMerge = new Map<string, { paths: Set<string>; whole: boolean; named: boolean }>();
  for (const row of rows) {
    if (row.state !== "confirmed" || (isShadowRow(row) && live)) continue;
    const merge = row.detail?.["merge"];
    const paths = stringsOf(row.detail?.["paths"]);
    if (typeof merge !== "string" || paths === null) continue;
    const have = byMerge.get(merge) ?? { paths: new Set<string>(), whole: false, named: false };
    // The bare word `all` is `whole`. It is not a file, even one named all.
    // A row that also names files sets `files`, and those paths do count.
    const namesFiles = row.detail?.["files"] === true || row.detail?.["whole"] !== true;
    if (row.detail?.["whole"] === true) have.whole = true;
    if (namesFiles) {
      have.named = true;
      for (const path of paths) have.paths.add(path);
    }
    byMerge.set(merge, have);
  }
  return [...byMerge].map(([merge, have]) => ({
    merge,
    paths: [...have.paths],
    ...(have.whole ? { whole: true } : {}),
    ...(have.whole && have.named ? { named: true } : {}),
  }));
}

/**
 * The pull request with what the mergeability says about the merge queue. On
 * GitHub only that answer has it. What the pull request says itself counts.
 */
function withQueue(pull: PullRequest, mergeability: Readable<Mergeability>): PullRequest {
  const inMergeQueue =
    pull.inMergeQueue ?? (mergeability.ok ? mergeability.value.inMergeQueue : undefined);
  return inMergeQueue === undefined ? pull : { ...pull, inMergeQueue };
}

/**
 * Reads every fact of a gate decision fresh, from the code host and the
 * stores, immediately before the decision.
 *
 * Invariants:
 * - Nothing comes from a payload or from an earlier job.
 * - Each field carries its own readability; a read that failed is never
 *   replaced by a default.
 * - Verdicts are the ones recorded for exactly the head read here.
 * - Holds are those in the hold store and those in the description; an unreadable store
 *   makes the body trust unreadable, which the gate treats as held.
 * - Nothing is scanned here, and no scan is asked for without consent.
 * - With `earlier`, facts read before in the same job, only what cannot
 *   change for one commit (its files, commits, scans, history) and the rule waivers are
 *   taken over, and only while the head is the same. All else is read again.
 */
export async function readGateFacts(
  deps: GateDeps,
  ctx: Pick<HandlerContext, "job" | "signal">,
  scope: Scope,
  earlier?: GateFacts,
): Promise<GateFacts> {
  const { threadKey } = ctx.job;
  const { host, pr: ref, repo } = scope;
  const takenAt = deps.clock.now();
  const [pr, decision] = await Promise.all([
    attempt(() => host.prs.get(ref)),
    deps.readConsent(ref),
  ]);
  // As in `attempt`: what fails for the moment is tried again and never called unreadable.
  if (decision.passing) throw new TransientError("consent could not be read just now");
  const consent = toReadableConsent(decision);
  const botId = deps.self(repo.forgeId).accountIds.find((id) => id !== "") ?? null;
  const selfIds = deps.self(repo.forgeId).accountIds.filter((id) => id !== "");
  const { facts } = deps;
  const people = { trustedIds: facts.trustedIds(repo), bots: facts.bots(repo) };
  const replyAuthors = { botId, selfIds, ...people };
  const budget = await attempt(() => deps.facts.budget(threadKey));
  const budgetInput = { stopped: !budget.ok || budget.value.stopped };
  const budgets: Readable<readonly BudgetStatus[]> = budget.ok
    ? readable(budget.value.statuses)
    : failed(budget);

  if (!pr.ok) {
    const none = failed(pr);
    const scans = noScans("");
    return {
      snapshot: {
        ref,
        threadKey,
        takenAt,
        pr: none,
        labels: none,
        consent,
        bodyTrust: none,
        approval: none,
        changeRequests: none,
        approverRoles: none,
        mergeability: none,
        checks: none,
        threads: none,
        activity: none,
        internalVerdict: none,
        externalVerdict: none,
        budgets,
      },
      inputs: {
        checks: {
          ...{ head: "", verdict: "unreadable" },
          hostRules: { state: "unread", cause: none },
        },
        secrets: scans.secrets,
        vulnerabilities: scans.vulnerabilities,
        budget: budgetInput,
        ...{ base: none, pendingInstruction: none, newComments: none },
        waitingSince: null,
        replyAuthors,
      },
      rules: { head: "", files: none, commits: none, waivers: none },
      ...{ scans, newComments: null, off: decision.reason === "opted-out" ? true : null },
    };
  }

  const pull = pr.value;
  const head = pull.headSha;
  const kept = earlier?.rules.head === head ? earlier : undefined;
  const stages = deps.stages(repo);
  const reviewed = stages.internal === "required" || stages.external === "required";
  const chain = stages.external === "off" ? null : deps.externalReview(repo);
  const [since, base] = await Promise.all([
    headSince(deps, scope, threadKey, head),
    attempt(() => readBase(host, pull, facts.baseBranches(repo))),
  ]);
  // One read for the holds and for the reviewers.
  const listed = Promise.resolve().then(() => host.comments.list({ kind: "pr", ...ref }));
  const built = await attempt(() => readBuildOpen(deps, scope, pull));
  // Unread: it can be one that has something to prove.
  const proves = !built.ok || (built.value?.length ?? 0) > 0;
  const [approval, standing, mergeability, checks, talk, bodyTrust, internalVerdict, activity] =
    await Promise.all([
      attempt(() => host.reviews.approvals(ref)),
      attempt(async () => {
        const requests = await readChangeRequests(deps, scope, threadKey);
        const starting = await requestsThatStart(deps, scope, threadKey, pull);
        return { requests, startsFixer: starting.length > 0 };
      }),
      attempt(() => readMergeability(host, pull, proves || (facts.needsUpToDate?.(repo) ?? true))),
      attempt(async () => {
        const compared = comparedBase(pull.baseBranch, facts.baseBranches(repo));
        return currentChecks(await host.checks.atCommit(repo, head, compared), head);
      }),
      attempt(async () => {
        const list = await host.threads.list(ref);
        return {
          list,
          objections: await readObjections(deps, scope, threadKey, list, people.trustedIds),
        };
      }),
      attempt(async (): Promise<BodyTrust> => {
        const [body, holds] = await Promise.all([
          deps.facts.body(pull),
          holdsInForce(deps, scope, threadKey, pull, listed),
        ]);
        return {
          ...body,
          holds: [...holds.byCommand, ...holds.inBody].map(({ reason }) => reason),
          holdPlaces: describeHolds(holds, scope.settings),
        };
      }),
      attempt(async () => {
        if (stages.internal === "off") return null;
        return reviewAtHead(deps.verdicts, scope, pull, threadKey);
      }),
      attempt(() => readActivity(deps, host, pull, threadKey, listed)),
    ]);
  const threads = talk.ok ? readable(talk.value.list) : talk;
  const { clearReview: clearTag, fix: fixTag } = scope.settings.tags;
  const changeRequests = standing.ok
    ? readable({
        ...standing.value.requests,
        startsFixer: standing.value.startsFixer,
        ...{ clearTag, fixTag },
      })
    : standing;
  let externalLate = false;
  let externalPausedUntil: Date | null = null;
  const externalVerdict = await attempt(async () => {
    if (chain === null) return null;
    if (!activity.ok) throw new Error("activity unreadable");
    const reading = await readChain({
      deps,
      target: scope,
      setup: await seated(deps, scope, chain, { threadKey, head, claim: false }),
      threadKey,
      activity: activity.value,
      headSince: since,
      baseChange: await baseChange(deps, scope, threadKey, pull),
    });
    externalLate = reading.verdict.kind === "waiting" && reading.late;
    externalPausedUntil = reading.pausedUntil;
    // Nobody was asked yet: that is "no review on record", which routes to the stage, not a wait.
    return reading.verdict.kind === "waiting" && reading.due.length > 0 ? null : reading.verdict;
  });

  const asked = proves || (deps.facts.asksForApproval?.(repo) ?? true);
  const roles = asked ? await approverRoles(deps, scope, pull, approval) : ROLES_NOT_ASKED;
  const approvals = afterMove(approval, await baseMove(deps, threadKey, pull));

  const wired = async <T>(read: (() => Promise<T>) | undefined): Promise<Readable<T>> =>
    read === undefined ? unreadable("unreadable", "not-wired") : attempt(read);
  const sources = deps.facts;
  const readRules = async (): Promise<GateRuleFacts> => {
    const reads = (need: "files" | "commits"): boolean => sources.rulesRead?.(repo, need) ?? true;
    const notAsked = unreadable("unreadable", "not-asked");
    const [files, commits, waivers] = await Promise.all([
      reads("files") ? attempt(() => host.prs.files(ref)) : notAsked,
      !reads("commits")
        ? notAsked
        : wired(
            sources.ruleCommits &&
              (() => sources.ruleCommits?.(pull, threadKey) ?? Promise.resolve([])),
          ),
      wired(
        sources.ruleWaivers &&
          (() => sources.ruleWaivers?.(threadKey, head) ?? Promise.resolve([])),
      ),
    ]);
    return { head, files, commits, waivers };
  };
  const readStored = () =>
    decision.granted
      ? readScans(deps, scope, threadKey, pull)
      : Promise.resolve(noScans(head, decision.reason === "rate-limited"));
  const scans = kept?.scans ?? (await readStored());
  const { scripts } = scans;
  const rules = kept?.rules ?? { ...(await readRules()), ...(scripts && { scripts }) };

  // Without consent Hail merges nothing, and no command waits to be heard. But a queue may still
  // merge on Hail's own check, and so may another merger, which an `off` takes back (ADR 0011, 0017).
  const mayStillMerge =
    scope.settings.clearCheck !== undefined ||
    (scope.settings.reviewCheck !== undefined &&
      host.mergeQueue?.line !== undefined &&
      pull.inMergeQueue !== false);
  const history = new Map(kept?.history);
  const [checksInput, news, stopped, pendingInstruction, verifiedFixes, settledReplies] =
    await Promise.all([
      deps.facts.checks(pull, checks),
      attempt(async () =>
        decision.granted || mayStillMerge
          ? readNewComments(deps, scope, threadKey, head, await listed)
          : Promise.resolve(null),
      ),
      // Consent says so itself where the opt-in still stands. Without one, only the record does.
      attempt(async () => {
        if (decision.reason === "opted-out") return true;
        if (decision.granted || !mayStillMerge) return false;
        return (await activeStops(deps, threadKey)).length > 0;
      }),
      attempt(async () => {
        const fixing = await deps.jobs.list({
          threadKey,
          states: ["queued", "claimed"],
          kinds: ["run.fixer"],
        });
        return fixing.length > 0;
      }),
      readVerifiedFixes(
        ...([deps, ctx, scope, pull, threads] as const),
        {
          ...replyAuthors,
          ...(kept?.inputs.replyAuthors.verifiedFixes === undefined
            ? {}
            : { verifiedFixes: kept.inputs.replyAuthors.verifiedFixes }),
        },
        reviewed,
        history,
      ),
      readSettledReplies(
        ...([deps, ctx, scope, pull, threads.ok ? threads.value : []] as const),
        { ...(kept?.inputs.replyAuthors ?? {}), botId },
        reviewed,
        history,
      ),
    ]);
  const heard = decision.granted ? news : readable(null);

  const by: GateInputs["replyAuthors"] = {
    ...replyAuthors,
    settledReplies,
    objections: talk.ok ? talk.value.objections : [],
    openRemarks: threads.ok ? openRemarksOf(threads.value, chain, activity) : [],
    ...(verifiedFixes === undefined ? {} : { verifiedFixes }),
  };
  const passed = await readPassedThreads(deps, scope, threads, checksInput, by, reviewed);
  const baseChanges = scans["base-changes"];
  const acceptedBaseLoss =
    baseChanges === undefined ? [] : await acceptedLosses(deps, scope, threadKey);

  return {
    snapshot: {
      ref: pull.ref,
      threadKey,
      takenAt,
      pr: readable(withQueue(pull, mergeability)),
      labels: readable(pull.labels),
      consent,
      bodyTrust,
      ...approvals,
      changeRequests,
      approverRoles: roles,
      mergeability,
      checks,
      threads,
      activity,
      internalVerdict,
      externalVerdict,
      budgets,
    },
    inputs: {
      checks: checksInput,
      secrets: scans.secrets,
      vulnerabilities: scans.vulnerabilities,
      ...(baseChanges === undefined ? {} : { baseChanges, acceptedBaseLoss }),
      budget: budgetInput,
      ...(built.ok && built.value === null
        ? {}
        : { buildOpen: built.ok ? readable(built.value ?? []) : built }),
      ...{ base, pendingInstruction },
      newComments: heard.ok ? readable(pendingOf(heard.value)) : heard,
      externalLate,
      waitingSince: null,
      replyAuthors: { ...by, ...(passed === undefined ? {} : { passedThreads: passed }) },
      ...{ headSince: since, externalPausedUntil },
    },
    rules,
    scans,
    newComments: heard.ok ? heard.value : null,
    history,
    off: anyOf(stopped, news.ok ? readable(news.value?.off === true) : news),
  };
}
