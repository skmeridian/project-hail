/** The handler of `run.build-look`: one look at one issue, and its plan or its build when it is its turn. */
import { nextBuildRound, buildPlanDigest } from "../../core/buildItems.js";
import type { BuildItem, BuildItemPatch, BuildItemState } from "../../core/buildItems.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { classifyError, isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext, JsonValue, NewJob, Outcome } from "../../core/types.js";
import { BUILD_LOOK_KIND } from "../../forge/issueLook.js";
import { repoKeyFor } from "../../forge/types.js";
import type { RepoRef } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import {
  formatDedupeKey,
  formatIssueThreadKey,
  parseIssueThreadKey,
} from "../../util/threadKey.js";
import { decideLook, finished, placesOf, UNREAD_LOOK_MS, wantsSlot } from "../build/decideLook.js";
import type { BuildCause, DecideLookInput, LookDecision, PlanCause } from "../build/decideLook.js";
import { partsOfRound } from "../build/splitProgress.js";
import type { PlanApproval } from "../build/concerns.js";
import { decidePlan } from "../build/decidePlan.js";
import { rankBuilds } from "../build/rankBuilds.js";
import { maintains } from "../build/facts.js";
import { createPlanFileReader } from "../build/planFiles.js";
import { planPaths, readPlanFiles } from "../build/validatePlan.js";
import { repoOfJob } from "../jobRepo.js";
import type { PlanAnswer } from "../types.js";
import { questionOf, readBuild } from "./buildFacts.js";
import type { BuildQuestion, BuildReading, BuildScope } from "./buildFacts.js";
import { ignore, ownership, ownershipLost } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { buildStep, NEW_BUILD, NO_BUILD } from "./buildStep.js";
import { answerReply, commentDigest, readReplies, sayChanged, sayOnIssue } from "./issueTalk.js";
import type { PostedComment } from "./issueTalk.js";
import { renderPlannerPrompt } from "./planPrompt.js";
import { planRunId, runPlan } from "./planRun.js";
import type { PlanRunResult, PlanStop } from "./planRun.js";
import { createPlanTurns } from "./planTurn.js";
import { endedByClosing, followPull, lookAtEnded, reopenLookAt, reopenPull } from "./followPull.js";
import type { FollowSteps } from "./followPull.js";
import { beginOpening, openPull } from "./openPull.js";
import type { OpenSteps } from "./openPull.js";
import { splitWork, unnotedPart } from "./splitWork.js";
import { agentStepDeps } from "./ports.js";
import type { HandlerFactory } from "./registry.js";

const EVENT = "build.look";
/** How often one job decides again after a write of its own. Then a new job goes on. */
const MOST_VISITS = 6;
const RETRY_MS = 10 * 60_000;
/** No agent may run, or no budget is left: a person changes that, or a new day does. */
const REFUSED_MS = 60 * 60_000;
/** Failures of an answer that was stored: the next question must not find it again. */
const ANSWER_FAILURES: ReadonlySet<string> = new Set([
  "build-plan-unusable",
  "build-no-usable-plan",
]);
const MAX_STORED_PLAN = 65_536;

/** The job that looks at one issue. The queue refuses one that does not name its repository. */
export function buildLookJob(
  repo: RepoRef,
  repoId: string,
  issue: number,
  defaultForgeId: string,
): NewJob {
  const threadKey = formatIssueThreadKey(repo.forgeId, repoId, issue);
  return {
    kind: BUILD_LOOK_KIND,
    threadKey,
    dedupeKey: formatDedupeKey(threadKey, BUILD_LOOK_KIND),
    payload: { issue, repoKey: repoKeyFor(repo, defaultForgeId) },
  };
}

/** Its pull request is on the code host, or on its way there. */
const isBegun = ({ state }: BuildItem): boolean => state === "opening" || state === "open";

const wasSaid = ({ notices, round }: BuildItem, reason: string): boolean =>
  notices.some((said) => said.reason === reason && said.round === round);

/** A build that ended on the code host, and a worker died before it said so, or it is due for another look. */
const owesWord = (row: BuildItem): boolean =>
  isEnd(row.state) &&
  row.branch !== null &&
  (row.nextTryAt !== null || (row.reason !== null && !wasSaid(row, row.reason)));

async function scopeOf(deps: HandlerDeps, ctx: HandlerContext): Promise<BuildScope | Outcome> {
  const { planning } = deps.agentStep;
  const thread = parseIssueThreadKey(ctx.job.threadKey);
  const repo = repoOfJob(ctx.job, deps.forges.defaultForgeId);
  if (planning === undefined || thread === null || repo === null) {
    return ignore(ctx, EVENT, "issue-repository-unknown", "the job names no issue to look at");
  }
  const settings = deps.settingsFor(repo);
  const build = planning.buildFor(repo);
  const off = (): Outcome =>
    ignore(ctx, EVENT, "build-disabled", "building is off for the repository");
  if (settings === null || build === null) return off();
  if (!build.enabled) {
    // What has begun on the code host is still brought to its end.
    const key = { forge: repo.forgeId, repoId: thread.repoId, repo: repo.slug };
    const row = await planning.items.get({ ...key, issue: thread.number });
    // One that has ended with a pull request: a person may have set the label on that.
    const known = row !== null && row.state === "stopped" && row.pullNumber !== null;
    if (row === null || !(isBegun(row) || known || owesWord(row))) return off();
  }
  const denied = ({ notNow }: { readonly notNow?: boolean }): Outcome => {
    if (notNow === true) throw ownershipLost();
    return ignore(ctx, EVENT, "not-owned", "this installation may not act on the repository");
  };
  const grant = await ownership(deps, repo);
  if (!grant.allowed) return denied(grant);
  const host = deps.forges.get(repo.forgeId);
  if (host.issueSource === undefined || host.repo.stableId === undefined) {
    return ignore(ctx, EVENT, "build-unsupported", "the code host cannot be asked about issues");
  }
  // The name may belong to another repository by now. The id is the one the issue was stored under.
  const scope: BuildScope = {
    ...{ deps, planning, host, repo, settings, build, epoch: grant.epoch },
    now: () => ctx.clock.now(),
    key: { forge: repo.forgeId, repoId: thread.repoId, repo: repo.slug, issue: thread.number },
  };
  if ((await host.repo.stableId(repo)) !== thread.repoId) {
    if (writeModeOf(host, repo) === "live") await putOff(scope, ctx);
    return ignore(ctx, EVENT, "issue-repository-moved", "the name belongs to another repository");
  }
  // The lease above was found by the name alone. With the id it is refused when it was given for
  // another repository that had this name, and every later question about this job carries the id.
  const exact = { ...repo, id: thread.repoId };
  const again = await ownership(deps, exact);
  return again.allowed ? { ...scope, repo: exact, epoch: again.epoch } : denied(again);
}

/** Nothing can be done about this issue now. Its row is not asked for again before a while. */
async function putOff(scope: BuildScope, ctx: HandlerContext): Promise<void> {
  const row = await scope.planning.items.get(scope.key);
  if (row === null) return;
  const now = scope.now();
  const due = row.nextTryAt !== null && row.nextTryAt <= now;
  if (!holdsSlot(row) && !due && !wantsSlot({ row }, now)) return;
  const look: Look = { ...NOTHING_READ, scope, ctx };
  await move(look, row, besideSlot(row), { nextTryAt: after(now, REFUSED_MS) });
}

/** One look: what was read, and what this job already did about it. */
interface Look {
  readonly scope: BuildScope;
  readonly ctx: HandlerContext;
  reading: BuildReading;
  /** The run that held the slot was counted as an attempt, or is this job's own. */
  counted: boolean;
  /** This job started an agent, so its error was paid for. */
  asked: boolean;
  /** The newest question that was put to the rules. */
  question: BuildQuestion | null;
}

/** Before anything was read. */
const UNREAD: BuildReading = {
  ...{ read: null, repositoryReadable: { ok: false }, pulls: null },
  roleOf: () => Promise.resolve({ ok: false }),
  issueOf: () => Promise.resolve(null),
};

const NOTHING_READ = { reading: UNREAD, counted: false, asked: false, question: null } as const;

/** Null: a row was written, so decide again. */
type Step = OutcomeWithFollowUps | null;

const after = (at: Date, ms: number): Date => new Date(at.getTime() + ms);

function done(ctx: HandlerContext, code: string, sentence: string, next?: NewJob | null): Step {
  ctx.log.event(EVENT, { reason: code });
  const followUps = next === undefined || next === null ? {} : { followUps: [next] };
  return { kind: "done", summary: sentence, reason: code, ...followUps };
}

const lookAt = ({ deps, repo, key }: BuildScope, issue: number): NewJob =>
  buildLookJob(repo, key.repoId, issue, deps.forges.defaultForgeId);

/**
 * A look for an issue that wants the slot now. That look finds the first one
 * in line. One that is ready comes before one that waits, which may find no place.
 */
function another({ scope }: Look, { input }: BuildQuestion): NewJob | null {
  const wanting = input.rows.filter(
    (item) => item.row.issue !== scope.key.issue && wantsSlot(item, input.now),
  );
  const found = wanting.find(({ row }) => row.state === "ready") ?? wanting[0];
  return found === undefined ? null : lookAt(scope, found.row.issue);
}

/** Writes the row. False: it has moved on, or another issue has the slot. */
async function move(
  look: Look,
  row: BuildItem,
  to: BuildItemState,
  patch: BuildItemPatch,
  next: NewJob | null = null,
): Promise<boolean> {
  const { scope, ctx } = look;
  await ctx.heartbeat();
  if (!holdsSlot(row) || to === "planning" || to === "building") {
    return scope.planning.items.compareAndSet(scope.key, row.state, row.revision, to, patch);
  }
  const { id, attempts } = ctx.job;
  return scope.planning.leaveSlot({
    ...{
      key: scope.key,
      revision: row.revision,
      from: row.state === "building" ? "building" : "planning",
      to,
      patch,
      next,
    },
    enqueueId: `${id}:${String(attempts)}:${String(row.revision)}`,
  });
}

const movedOn = ({ scope, ctx }: Look): Step =>
  done(ctx, "build-row-moved", "The issue changed meanwhile.", lookAt(scope, scope.key.issue));

/** Why a part ended when its parent, or a part before it, did. That is said on the parent only. */
const SAID_ON_PARENT: ReadonlySet<string> = new Set([
  ...["build-parent-closed", "build-parent-gone", "build-parent-not-opted-in"],
  "build-part-stopped",
]);

/** Says a stored reason on the issue once. The row notes it only afterwards; the effect ledger keeps a crash from repeating it. */
async function tell(look: Look, reason: string): Promise<void> {
  const { scope, ctx } = look;
  const row = await scope.planning.items.get(scope.key);
  if (row === null) return;
  const { round, state, notices } = row;
  if (row.parentIssue !== null && SAID_ON_PARENT.has(reason)) return;
  // The code host closes the issue with the merge, and that says it.
  if (reason === "build-merged" && row.completion === "full") return;
  if (wasSaid(row, reason)) return;
  await ctx.heartbeat();
  // An issue that is gone takes no comment.
  let said: PostedComment | null = null;
  try {
    if (reason !== "issue-absent") said = await sayOnIssue(scope, ctx, row, reason);
  } catch (error) {
    // When the queue gives up, the regular look says it: nobody else would ever hear of it.
    if (!isLeaseNotHeld(error)) {
      const nextTryAt = row.nextTryAt ?? after(scope.now(), RETRY_MS);
      await move(look, row, state, { nextTryAt });
    }
    throw error;
  }
  await move(look, row, state, {
    notices: [...notices, { reason, round }].slice(-50),
    // Only what is written after this comment answers it.
    ...(state === "question" && reason === row.reason
      ? {
          questionCommentId: said?.id ?? null,
          questionAt: said === null ? null : new Date(said.at),
        }
      : {}),
  });
}

/** Whether the row holds the one place of its repository. */
const holdsSlot = ({ state }: BuildItem): boolean => state === "planning" || state === "building";
/** Where a row goes that gives its place back without an end. */
const besideSlot = ({ state }: BuildItem): BuildItemState =>
  state === "planning" ? "waiting" : state === "building" ? "ready" : state;

const isEnd = (state: BuildItemState): boolean =>
  state === "question" || state === "stopped" || state === "done";

async function keep(look: Look, row: BuildItem | null, code: string, said: string): Promise<Step> {
  const { reading, scope, ctx } = look;
  if (row !== null) {
    const { read } = reading;
    const state = read?.kind === "issue" ? read.issue.state : null;
    const waited = row.nextTryAt !== null || row.unreadWaitAt !== null;
    if ((state !== null && state !== row.issueState) || waited) {
      await move(look, row, row.state, {
        ...(state === null ? {} : { issueState: state, issueReadAt: scope.now() }),
        // Everything was read, so nothing is waited for: a time left here would be due for ever.
        ...{ nextTryAt: reopenLookAt(row, scope.now()), unreadWaitAt: null },
      });
    }
    if (isEnd(row.state) && row.reason !== null) await tell(look, row.reason);
  }
  return done(ctx, code, said);
}

/** A next try that has come is done with this look. Left in the row, the regular look would ask again for ever. */
function tried(row: BuildItem, now: Date): BuildItemPatch | null {
  return row.nextTryAt !== null && row.nextTryAt <= now ? { nextTryAt: null } : null;
}

/** A code of a wait for a fact, which has a limit of its own. */
const isUnread = (code: string): boolean => /-unread(?:able)?$/u.test(code);

async function wait(
  look: Look,
  question: BuildQuestion,
  row: BuildItem | null,
  decision: Extract<LookDecision, { readonly kind: "wait" }>,
): Promise<Step> {
  const { scope, ctx } = look;
  const { code, sentence, at } = decision;
  if (row === null) {
    // Nothing is stored about it, so the job itself comes back.
    const again = at === undefined ? null : { ...lookAt(scope, scope.key.issue), availableAt: at };
    return done(ctx, code, sentence, again);
  }
  const now = scope.now();
  const missing = isUnread(code);
  // A try that is not due yet read nothing new, so a wait for a fact that began before it goes on.
  const kept = code === "build-retry-later" ? row.unreadWaitAt : null;
  const since = missing ? (row.unreadWaitAt ?? now) : kept;
  // What a person was asked, or that a plan is ready, stays the reason of the row.
  const own = row.state === "waiting" || row.state === "planning" || row.state === "building";
  const patch: BuildItemPatch = {
    ...(own ? { reason: code } : {}),
    ...(at === undefined ? tried(row, now) : { nextTryAt: at }),
    unreadWaitAt: since,
    // It waits for something else now, so the checks are not being tried.
    ...(code === "build-retry-later" ? {} : { uncheckedSince: null }),
    ...(code === "build-no-place" ? { placeWaitAt: row.placeWaitAt ?? now } : {}),
  };
  const slot = holdsSlot(row);
  // Without a time the refusal is the whole repository's, or the issue left the slot to the others.
  const next = at === undefined && !slot ? null : another(look, question);
  if (!(await move(look, row, besideSlot(row), patch, next))) return movedOn(look);
  if (missing && now.getTime() - (since ?? now).getTime() >= scope.build.unreadWaitMs) {
    await tell(look, code);
  }
  const noPlace = code === "build-no-place" ? row.placeWaitAt : null;
  if (noPlace !== null && now.getTime() - noPlace.getTime() >= scope.build.placeNoticeMs)
    await tell(look, code);
  return done(ctx, code, sentence, slot ? null : next);
}

async function stop(
  look: Look,
  question: BuildQuestion,
  row: BuildItem | null,
  { code, sentence }: LookDecision,
): Promise<Step> {
  const { scope, ctx } = look;
  const next = another(look, question);
  if (row === null) {
    const opted = optIn(question, scope.now());
    // Without the time of the label a later one could never start a new round.
    if (opted === null) return done(ctx, code, sentence);
    await ctx.heartbeat();
    await scope.planning.items.insert({ ...scope.key, state: "stopped", reason: code, ...opted });
  } else {
    const unnoted = row.state === "split" ? await unnotedPart(scope, row) : null;
    const left =
      unnoted === null
        ? {}
        : { ruling: { concerns: concernsOf(row).map((item) => ({ ...item })), unnoted } };
    const patch = {
      reason: code,
      nextTryAt: null,
      unreadWaitAt: null,
      ...NO_BUILD,
      ...left,
    };
    if (!(await move(look, row, "stopped", patch, next))) return movedOn(look);
  }
  await tell(look, code);
  // The parts stand on this issue's label, and nothing else tells them.
  const parts = row === null ? [] : partsOfRound(row).filter((part) => !part.done);
  const looks = parts.flatMap(({ issue }) => (issue === null ? [] : [lookAt(scope, issue)]));
  const said = done(ctx, code, sentence, row !== null && holdsSlot(row) ? null : next);
  return said === null ? null : { ...said, followUps: [...(said.followUps ?? []), ...looks] };
}

/** What a row keeps of the label it was opted in with, or null when its time could not be read. */
function optIn({ facts }: BuildQuestion, now: Date) {
  const { optedInAt, textDigest } = facts;
  const { appliedBy } = facts.facts;
  if (!optedInAt.ok || Number.isNaN(Date.parse(optedInAt.value))) return null;
  return {
    optedAt: new Date(optedInAt.value),
    optedBy: appliedBy.ok ? appliedBy.value.accountId : null,
    ...(textDigest.ok ? { textHash: textDigest.value, textHashAt: now } : {}),
    ...{ issueState: "open" as const, issueReadAt: now },
  };
}

async function start(
  look: Look,
  question: BuildQuestion,
  row: BuildItem | null,
  { code }: LookDecision,
): Promise<Step> {
  const { scope, ctx } = look;
  const opted = optIn(question, scope.now());
  if (opted === null) return done(ctx, "issue-facts-unread", "The time of the label is unread.");
  await ctx.heartbeat();
  if (row === null) {
    await scope.planning.items.insert({ ...scope.key, state: "waiting", reason: code, ...opted });
    return null;
  }
  const patch = { ...nextBuildRound(row), ...opted, reason: code };
  return (await move(look, row, "waiting", patch)) ? null : movedOn(look);
}

/** The labels a maintainer set: only they choose an agent. */
function chosenLabels({ facts }: BuildQuestion): readonly string[] | null {
  const { labels } = facts.rank;
  if (!labels.ok) return null;
  return labels.value.flatMap(({ name, appliedBy }) =>
    appliedBy.ok && maintains(appliedBy.value) ? [name] : [],
  );
}

/** Whose turns the plans of the repository used, oldest first. */
function planTurns({ input }: BuildQuestion): string[] {
  return input.rows
    .flatMap(({ row }) => (row.planTurn === null ? [] : [row.planTurn]))
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .map((turn) => turn.of);
}

/** Notes whose turn it is, right before the agent starts. A row that left the slot meanwhile keeps its own. */
async function noteTurn(look: Look, turnOf: string): Promise<void> {
  const { key, planning, now } = look.scope;
  const row = await planning.items.get(key);
  const patch = { planTurn: { of: turnOf, at: now() }, unreadWaitAt: null };
  if (row?.state === "planning") await move(look, row, "planning", patch);
  look.asked = true;
}

/** Why a running planner should end now. What cannot be read ends nothing. */
function stopCheck({ scope }: Look, textDigest: string, digestOf: DigestOf) {
  return async (): Promise<PlanStop | null> => {
    const row = await scope.planning.items.get(scope.key);
    if ((row?.held ?? null) !== null) return "hold";
    const reading = await readBuild(scope);
    const { read } = reading;
    if (read === null) return null;
    if (read.kind !== "issue" || read.issue.state === "closed") return "closed";
    const { facts, textDigest: now } = (await digestOf(reading, row)).facts;
    const parent = facts.parentConsent.ok ? facts.parentConsent.value : undefined;
    if (parent === null && facts.labelOn.ok && !facts.labelOn.value) return "label-gone";
    if (parent && !(parent.open && parent.labelOn)) return "label-gone";
    return now.ok && now.value !== textDigest ? "text-changed" : null;
  };
}
type DigestOf = (reading: BuildReading, row: BuildItem | null) => Promise<BuildQuestion>;

/** Takes the slot, runs the planner and stores what came of it. */
async function plan(
  look: Look,
  question: BuildQuestion,
  row: BuildItem,
  cause: PlanCause,
): Promise<Step> {
  const { scope, ctx } = look;
  const { planning, host, repo, key, build } = scope;
  const { read } = look.reading;
  const { textDigest, comments } = question.facts;
  const role = planning.settingsFor(repo);
  if (read?.kind !== "issue" || !read.issue.body.known || !textDigest.ok || !comments.ok) {
    const at = after(scope.now(), RETRY_MS);
    const sentence = "The issue or its comments could not be read.";
    return wait(look, question, row, { kind: "wait", code: "issue-facts-unread", sentence, at });
  }
  if (role === null) {
    return wait(look, question, row, {
      ...{ kind: "wait", code: "build-no-agent", at: after(scope.now(), REFUSED_MS) },
      sentence: "No agent is configured to plan.",
    });
  }
  const { rules } = build;
  const nonce = scope.deps.agentStep.newNonce();
  const prompt = renderPlannerPrompt({
    issue: {
      title: read.issue.title,
      description: read.issue.body.value,
      comments: comments.value,
    },
    ...{ template: role.template, maxDataChars: role.maxDataChars, nonce },
    maxChangedLines: Math.floor(rules.maxChangedLines * rules.maxShare),
  });
  if (prompt.kind === "unread") {
    const at = after(scope.now(), RETRY_MS);
    return wait(look, question, row, {
      ...{ kind: "wait", code: "issue-facts-unread", sentence: prompt.reason, at },
    });
  }
  const branch = await host.repo.defaultBranch(repo);
  const base = await host.repo.branchHead(repo, branch);
  if (base === null) {
    const at = after(scope.now(), RETRY_MS);
    const sentence = "The base branch could not be read.";
    return wait(look, question, row, { kind: "wait", code: "build-base-unread", sentence, at });
  }
  if (row.state !== "planning") {
    const patch = {
      ...{ reason: "build-plan", nextTryAt: null },
      // Only a person's word begins the limits again. A base that moves all the time would lift them.
      ...(cause === "text changed" || cause === "answered" ? NO_BUILD : NEW_BUILD),
    };
    if (!(await move(look, row, "planning", patch))) return movedOn(look);
    look.counted = true;
  }
  if ((await planning.items.get(key))?.state !== "planning") return movedOn(look);
  const answerId = cause === "answered" || row.planNumber > 0 ? row.acceptedCommentId : null;
  const answer = commentDigest(look.reading, answerId);
  const runId = planRunId({
    ...{ forge: key.forge, repoId: key.repoId, issue: key.issue, round: row.round },
    ...{ base, textDigest: textDigest.value, answerId, answerDigest: answer },
    badAnswers: row.badAnswers,
  });
  const checkStop = stopCheck(look, textDigest.value, (reading, now) =>
    questionOf(scope, reading, now, false),
  );
  const turns = createPlanTurns({
    ...{ deps: agentStepDeps(scope.deps), ctx, checkouts: planning.checkouts, repo, branch },
    ...{ baseCommit: base, settings: role, nonce, checkStop },
    ...{ labels: chosenLabels(question), turns: planTurns(question) },
    onTurn: (turnOf) => noteTurn(look, turnOf),
  });
  const answers = planning.answers({ forge: key.forge, repoId: key.repoId, issue: key.issue });
  const result = await runPlan(runId, {
    ...{ ...answers, ask: turns.ask, close: turns.close, checkStop, nonce },
    prompt: prompt.prompt.text,
  });
  // The run took a while. What it is used for is decided from what is there now.
  look.reading = await readBuild(scope);
  const held = await planning.items.get(key);
  if (held?.state !== "planning") return movedOn(look);
  const now = await questionOf(scope, look.reading, held, false);
  if (decideLook(now.input).kind !== "plan") return null;
  const sameText = now.facts.textDigest.ok && now.facts.textDigest.value === textDigest.value;
  if (!sameText || commentDigest(look.reading, answerId) !== answer) {
    const patch = { reason: "build-text-changed", unreadWaitAt: null };
    return (await move(look, held, "waiting", patch)) ? null : movedOn(look);
  }
  const used = { base, textDigest: textDigest.value };
  return await settle(look, now, held, result, used);
}

interface UsedFor {
  readonly base: string;
  readonly textDigest: string;
}

/** Stores what the run came to. */
async function settle(
  look: Look,
  question: BuildQuestion,
  row: BuildItem,
  result: PlanRunResult,
  used: UsedFor,
): Promise<Step> {
  const { scope } = look;
  const later = (ms: number): Date => after(scope.now(), ms);
  const next = another(look, question);
  switch (result.kind) {
    case "plan":
      return land(look, question, row, result.plan, used);
    case "no-usable-answer":
      return failed(look, question, row, "build-no-usable-plan");
    case "failed":
      return failed(look, question, row, "build-planner-failed");
    case "interrupted": {
      // It says nothing about the issue, so it is no attempt.
      const patch = {
        ...{ reason: "build-planner-interrupted", nextTryAt: later(RETRY_MS) },
        unreadWaitAt: null,
      };
      return (await move(look, row, "waiting", patch, next)) ? null : movedOn(look);
    }
    case "refused": {
      const reason = result.refusal.kind === "budget" ? "build-no-budget" : "build-no-agent";
      const patch = { reason, nextTryAt: later(REFUSED_MS), unreadWaitAt: null };
      if (!(await move(look, row, "waiting", patch))) return movedOn(look);
      await tell(look, reason);
      return done(look.ctx, reason, "No agent may plan now.");
    }
    case "stopped":
      // The reason was over again at the read after the run: the slot goes back and the line decides.
      return (await move(look, row, "waiting", { reason: "build-plan", unreadWaitAt: null }))
        ? null
        : movedOn(look);
  }
}

/**
 * After an error: puts the issue out of the line for a while, so that one that
 * fails for good never holds up the others. The error itself goes on to the queue.
 *
 * - A lost lease writes nothing.
 * - A pause and a rate limit say nothing about the issue: only the slot goes back.
 * - An error that a repetition cannot cure, in this job's own planning, is a
 *   failure like any other: the second one in a row stops the issue with a notice.
 * - A run whose worker died was an attempt, whatever went wrong while it was
 *   looked at, and so is one that was paid for in this job. Otherwise a new base
 *   commit between two tries would pay for another one without end.
 */
async function setAside(look: Look, error: unknown): Promise<void> {
  if (isLeaseNotHeld(error)) return;
  const { scope, counted } = look;
  const row = await scope.planning.items.get(scope.key);
  if (row === null) return;
  const { retryClass } = classifyError(error);
  const planning = row.state === "planning";
  const own = holdsSlot(row) && counted;
  if (retryClass === "paused" || retryClass === "rate-limited") {
    if (own)
      await move(look, row, besideSlot(row), { reason: "build-paused", uncheckedSince: null });
    return;
  }
  const now = scope.now();
  // One whose next try has come would be asked for again and again, whatever its state is.
  const due = row.nextTryAt !== null && row.nextTryAt <= now;
  if (!holdsSlot(row) && !due && !wantsSlot({ row }, now)) return;
  const nextTryAt = after(now, RETRY_MS * (row.attempts + 1));
  const next = look.question === null ? null : another(look, look.question);
  // The answer of a build stays usable, so an error is no attempt. One that never ends is.
  const since = row.uncheckedSince ?? now;
  const lasts =
    row.state === "building" && now.getTime() - since.getTime() >= scope.build.unreadWaitMs;
  if (own && (retryClass === "fatal" || lasts)) {
    const reason = "build-look-failed";
    const run = row.failure?.reason === reason ? row.failure.run + 1 : 1;
    const patch = { reason, failure: { reason, run }, attempts: row.attempts + 1 };
    const build = planning ? {} : NO_BUILD;
    await move(
      ...([look, row, besideSlot(row)] as const),
      { ...patch, ...build, nextTryAt, unreadWaitAt: null },
      next,
    );
    return;
  }
  if (own && !planning) {
    await move(
      look,
      row,
      "ready",
      { reason: "build-paused", uncheckedSince: since, nextTryAt },
      next,
    );
    return;
  }
  if (planning && (!counted || look.asked)) {
    const patch = { reason: "build-paused", attempts: row.attempts + 1, nextTryAt };
    await move(look, row, "waiting", patch, next);
    return;
  }
  // Something could not be read. As for every such wait, a person hears of it when it lasts.
  const unreadWaitAt = row.unreadWaitAt ?? now;
  const patch = {
    ...(holdsSlot(row) ? { reason: "build-paused" } : {}),
    ...{ nextTryAt, unreadWaitAt },
  };
  await move(look, row, besideSlot(row), patch, next);
  if (now.getTime() - unreadWaitAt.getTime() >= scope.build.unreadWaitMs) {
    await tell(look, "issue-facts-unread");
  }
}

/** A real attempt that failed. The next decision says whether there is another one. */
async function failed(
  look: Look,
  question: BuildQuestion,
  row: BuildItem,
  reason: string,
): Promise<Step> {
  const attempts = row.attempts + 1;
  const run = row.failure?.reason === reason ? row.failure.run + 1 : 1;
  const nextTryAt = after(look.scope.now(), RETRY_MS * attempts);
  const badAnswers = row.badAnswers + (ANSWER_FAILURES.has(reason) ? 1 : 0);
  const patch = {
    ...{ reason, attempts, badAnswers, failure: { reason, run }, nextTryAt },
    unreadWaitAt: null,
  };
  const next = another(look, question);
  const all = row.state === "building" ? { ...patch, ...NO_BUILD } : patch;
  return (await move(look, row, besideSlot(row), all, next)) ? null : movedOn(look);
}

/** What is asked of a person now. Only what is written after it answers it, and it is said each time. */
function asking(row: BuildItem, code: string): BuildItemPatch {
  const { acceptedCommentId: before } = row;
  return {
    ...{ reason: code, nextTryAt: null, unreadWaitAt: null },
    ...{ acceptedCommentId: null, acceptedTextDigest: null },
    ...{ questionCommentId: null, questionAt: null },
    // After an approval the same plan can lead to the same question. It is a new one all the same.
    ...(before === null
      ? {}
      : {
          ruling: {
            ...(row.ruling as Record<string, JsonValue> | null),
            askedAfter: before,
          },
        }),
    notices: row.notices.filter((said) => said.reason !== code || said.round !== row.round),
  };
}

/** Builds the issue, or goes on with it, and writes what became of it. */
async function buildIt(
  look: Look,
  question: BuildQuestion,
  row: BuildItem,
  cause: BuildCause,
): Promise<Step> {
  const { scope, ctx } = look;
  if (cause === "interrupted" && !look.counted) {
    // The worker is gone. That is no attempt: its paid answer is used again.
    look.counted = true;
    const patch = { runsLost: row.runsLost + 1 };
    return (await move(look, row, "building", patch)) ? null : movedOn(look);
  }
  const end = await buildStep(
    {
      ...{ scope, ctx, chosenLabels },
      move: (held, to, patch) =>
        move(look, held, to, patch, another(look, look.question ?? question)),
      reread: async (held) => {
        look.reading = await readBuild(scope);
        return questionOf(scope, look.reading, held, false);
      },
      checkStop: (digest) =>
        stopCheck(look, digest, (reading, now) => questionOf(scope, reading, now, false)),
      holds: () => {
        look.counted = true;
      },
      asked: () => {
        look.asked = true;
      },
      approval: (held) =>
        held.planDigest === null || held.acceptedCommentId === null
          ? null
          : { digest: held.planDigest, concerns: concernsOf(held) },
    },
    question,
    row,
  );
  if (end.kind === "again") return null;
  const now = await scope.planning.items.get(scope.key);
  if (now === null || (now.state !== "building" && now.state !== "ready")) return movedOn(look);
  if (end.kind === "failed") return failed(look, question, now, end.reason);
  if (end.kind === "unread") {
    const at = after(scope.now(), RETRY_MS);
    return wait(look, question, now, {
      ...{ kind: "wait", code: end.reason, sentence: end.sentence, at },
    });
  }
  if (now.state === "building") {
    // The run took a while. A person's word that came meanwhile goes first; the build is found again.
    look.reading = await readBuild(scope);
    const { input } = await questionOf(scope, look.reading, now, false);
    const decided = decideLook(input).kind;
    if (decided !== "build" && decided !== "ask") return null;
  }
  const { to, reason, sentence, tell: say } = end;
  const patch = {
    ...(to === "question" ? asking(now, reason) : {}),
    ...{ reason, unreadWaitAt: null, ...end.patch },
  };
  const next = another(look, question);
  if (!(await move(look, now, to, patch, next))) return movedOn(look);
  if (say) await tell(look, reason);
  // Back in line without a wait: this job decides again.
  if (to === "ready" && patch.nextTryAt === null) return null;
  // A saved build goes on to its pull request in a job of its own.
  return done(ctx, reason, sentence, end.patch.result ? lookAt(scope, scope.key.issue) : null);
}

/** Stores a new plan with its number, and what the rules make of it. */
async function land(
  look: Look,
  question: BuildQuestion,
  row: BuildItem,
  answer: PlanAnswer,
  { base, textDigest }: UsedFor,
): Promise<Step> {
  const stored = JSON.parse(JSON.stringify(answer)) as JsonValue;
  const digest = buildPlanDigest({
    ...{ answer: stored, base, issueTextDigest: textDigest, round: row.round },
  });
  if (Buffer.byteLength(JSON.stringify(stored), "utf8") > MAX_STORED_PLAN) {
    return failed(look, question, row, "build-plan-unusable");
  }
  return rule(look, question, row, {
    ...{ answer, base, digest, approval: null },
    patch: {
      ...{ plan: stored, planNumber: row.planNumber + 1, planDigest: digest, planBase: base },
      ...{ textHash: textDigest, textHashAt: look.scope.now() },
      // An answer went into this plan. Its own question is a new one.
      ...{ acceptedCommentId: null, acceptedTextDigest: null },
    },
  });
}

/** The rules' word on a plan, new or approved, and the state that follows from it. */
async function rule(
  look: Look,
  question: BuildQuestion,
  row: BuildItem,
  plan: {
    readonly answer: PlanAnswer;
    readonly base: string;
    readonly digest: string;
    readonly approval: PlanApproval | null;
    readonly patch: BuildItemPatch;
  },
): Promise<Step> {
  const { scope, ctx } = look;
  const { host, repo, build } = scope;
  const { answer, base, digest, approval } = plan;
  const { read } = look.reading;
  const issue = read?.kind === "issue" ? read.issue : null;
  const files = await readPlanFiles(createPlanFileReader(host, repo, base), planPaths(answer));
  const landing = decidePlan({
    ...{ plan: answer, files, protectedPaths: build.protectedPaths, concernRules: build.concerns },
    issueText: `${issue?.title ?? ""}\n${issue?.body.known === true ? issue.body.value : ""}`,
    ...{ labels: question.facts.labels, planDigest: digest, rules: build.rules, approval },
    isPart: row.parentIssue !== null,
  });
  if (landing.kind === "unusable") return failed(look, question, row, "build-plan-unusable");
  const { state, code, sentence, concerns } = landing;
  const known = row.parts.length;
  const parts = answer.parts.map((_, index) => ({
    ...{ number: known + index + 1, round: row.round, issue: null },
    ...{ created: false, linked: false, done: false },
  }));
  const approvedBy = plan.patch.acceptedCommentId ?? null;
  // An approval of what is asked now covers what it covered before, too.
  const old = approval?.concerns ?? [];
  const added = concerns.filter(
    (item) => !old.some(({ kind, text }) => kind === item.kind && text === item.text),
  );
  const asked = state === "question";
  const covered = approval === null || asked ? [...old, ...added] : old;
  const patch: BuildItemPatch = {
    ...plan.patch,
    // The reply did not settle it, so it is no answer: it must not cause a new plan.
    ...(asked ? { acceptedCommentId: null, acceptedTextDigest: null } : {}),
    reason: code,
    // What an approval covers stays on record; the build compares it later.
    ruling: {
      ...{ code, concerns: covered.map((item) => ({ ...item })) },
      ...(asked && approvedBy !== null ? { askedAfter: approvedBy } : {}),
    },
    // Nobody outside tells of a new split, so the regular look finds it although this job dies.
    ...{ failure: null, nextTryAt: state === "split" ? scope.now() : null, unreadWaitAt: null },
    ...{ questionCommentId: null, questionAt: null },
    // Each plan has its own question, so the same reason is said again for a new one.
    notices: row.notices.filter((said) => said.reason !== code || said.round !== row.round),
    ...(state === "split" ? { parts: [...row.parts, ...parts] } : {}),
  };
  const next = another(look, question);
  if (!(await move(look, row, state, patch, next))) return movedOn(look);
  if (isEnd(state)) await tell(look, code);
  const goesOn = state === "split" || state === "ready";
  return done(ctx, code, sentence, goesOn ? lookAt(scope, scope.key.issue) : null);
}

/** The concerns a stored plan had when its question was asked. */
function concernsOf({ ruling }: BuildItem): PlanApproval["concerns"] {
  const stored = ruling as { readonly concerns?: PlanApproval["concerns"] } | null;
  return stored?.concerns ?? [];
}

/**
 * Takes a maintainer's reply to the question of this row, if there is one.
 *
 * Invariants:
 * - An approval is of exactly the stored plan: the same rules run again on the
 *   same base with it. It never causes a new plan by itself.
 * - An answer always does: it is one of the comments the planner is given.
 * - What could not be read may be a reply, so the issue is looked at again.
 *
 * Null: nothing was replied, and the issue stays as it is.
 */
async function takeReply(
  look: Look,
  question: BuildQuestion,
  row: BuildItem,
): Promise<{ readonly step: Step } | null> {
  const { scope, ctx, reading } = look;
  const { read, roleOf } = reading;
  if (row.state !== "question" || read?.kind !== "issue") return null;
  const reply = await readReplies(scope, read.issue, row, roleOf, question.facts.textDigest);
  switch (reply.kind) {
    case "none":
      return null;
    case "unread": {
      const at = after(scope.now(), UNREAD_LOOK_MS);
      const sentence = "The replies could not all be read.";
      const waiting = { kind: "wait" as const, code: "issue-facts-unread", sentence, at };
      return { step: await wait(look, question, row, waiting) };
    }
    case "say":
      await ctx.heartbeat();
      await answerReply(scope, ctx, reply, row.planNumber);
      return null;
    case "answered": {
      const patch = { acceptedCommentId: reply.commentId, acceptedTextDigest: reply.textDigest };
      return { step: (await move(look, row, "question", patch)) ? null : movedOn(look) };
    }
    case "approved": {
      const { plan, planBase, planDigest } = row;
      if (plan === null || planBase === null || planDigest === null) return null;
      const step = await rule(look, question, row, {
        // Stored by `land` from an answer that passed the schema.
        ...{ answer: plan as unknown as PlanAnswer, base: planBase, digest: planDigest },
        approval: { digest: planDigest, concerns: concernsOf(row) },
        patch: { acceptedCommentId: reply.commentId, acceptedTextDigest: reply.textDigest },
      });
      return { step };
    }
  }
}

async function carryOut(
  look: Look,
  question: BuildQuestion,
  row: BuildItem | null,
  decision: LookDecision,
): Promise<Step> {
  const { scope, ctx } = look;
  const { code, sentence } = decision;
  switch (decision.kind) {
    case "ignore":
      if (row !== null) await lookAtEnded(scope, followSteps(look), row);
      if (row !== null && endedByClosing(row)) {
        const step = await reopened(look, row);
        if (step !== "no") return step;
      }
      if (row !== null && owesWord(row)) return keep(look, row, code, sentence);
      return ignore(ctx, EVENT, code, sentence);
    case "follow":
      return row === null
        ? movedOn(look)
        : followed(look, await followPull(scope, followSteps(look), row));
    case "keep": {
      if (row !== null) await lookAtEnded(scope, followSteps(look), row);
      if (row !== null && endedByClosing(row)) {
        const step = await reopened(look, row);
        if (step !== "no") return step;
      }
      const reply = row === null ? null : await takeReply(look, question, row);
      return reply === null ? keep(look, row, code, sentence) : reply.step;
    }
    case "publish":
    case "open": {
      if (row === null) return movedOn(look);
      const steps = openSteps(look, question);
      const end =
        decision.kind === "open"
          ? await openPull(scope, ctx, steps, row, decision)
          : await beginOpening(scope, steps, row);
      if (end === null) return null;
      ctx.log.event(EVENT, { reason: end.code });
      const followUps = [...end.next];
      return { kind: "done", summary: end.sentence, reason: end.code, followUps };
    }
    case "wait":
      return wait(look, question, row, decision);
    case "ask": {
      if (row === null) return movedOn(look);
      const next = another(look, question);
      const patch = { ...asking(row, code), ...NO_BUILD };
      if (!(await move(look, row, "question", patch, next))) return movedOn(look);
      await tell(look, code);
      return done(ctx, code, sentence, holdsSlot(row) ? null : next);
    }
    case "build":
      return row === null ? movedOn(look) : buildIt(look, question, row, decision.cause);
    case "stop":
      return stop(look, question, row, decision);
    case "insert":
    case "new round":
      return start(look, question, row, decision);
    case "look at another":
      if (
        row !== null &&
        (row.reason !== code || row.unreadWaitAt !== null || tried(row, scope.now()) !== null)
      ) {
        const patch = { reason: code, unreadWaitAt: null, ...tried(row, scope.now()) };
        await move(look, row, row.state, patch);
      }
      return done(ctx, code, sentence, lookAt(scope, decision.issue));
    case "plan": {
      if (row === null) return movedOn(look);
      if (decision.cause === "interrupted" && !look.counted) {
        // The worker that ran it is gone. That was an attempt, or a crash could repeat for ever.
        look.counted = true;
        const patch = { attempts: row.attempts + 1 };
        return (await move(look, row, "planning", patch)) ? null : movedOn(look);
      }
      return plan(look, question, row, decision.cause);
    }
  }
}

const followSteps = (look: Look): FollowSteps => ({
  move: (row, to, patch) => move(look, row, to, patch),
  goOn: async (row, patch, next) => {
    await look.ctx.heartbeat();
    const { key, planning } = look.scope;
    const { id, attempts } = look.ctx.job;
    return planning.leaveSlot({
      ...{ key, revision: row.revision, from: "stopped", to: "open", patch, next },
      enqueueId: `${id}:${String(attempts)}:${String(row.revision)}`,
    });
  },
  tell: (reason) => tell(look, reason),
  changed: async (pull, by) => {
    await look.ctx.heartbeat();
    await sayChanged(look.scope, look.ctx, pull, by);
  },
});

const followed = (look: Look, end: Awaited<ReturnType<typeof followPull>>): Step =>
  end === null ? movedOn(look) : done(look.ctx, end.code, end.sentence);

async function reopened(look: Look, row: BuildItem): Promise<Step | "no"> {
  const end = await reopenPull(look.scope, followSteps(look), row);
  return end === "no" ? end : followed(look, end);
}

/** What opening a pull request may do to the row. */
function openSteps(look: Look, question: BuildQuestion): OpenSteps {
  const { scope, ctx } = look;
  return {
    // A saved build gives its slot back as soon as it has a branch.
    move: (row, to, patch) =>
      move(look, row, to, patch, holdsSlot(row) ? another(look, question) : null),
    take: async (row, patch) => {
      const listed = question.openByHail;
      if (listed === null || (row.state !== "building" && row.state !== "ready")) return false;
      await ctx.heartbeat();
      const { key, planning, build } = scope;
      return planning.leaveSlot({
        ...{ key, revision: row.revision, from: row.state, to: "opening", patch },
        next: holdsSlot(row) ? another(look, question) : null,
        room: { listed, most: build.maxOpenPrs },
        enqueueId: `${ctx.job.id}:${String(ctx.job.attempts)}:${String(row.revision)}`,
      });
    },
    leave: async (row, to, patch, next) => {
      await ctx.heartbeat();
      const { key, planning } = scope;
      return planning.leaveSlot({
        ...{ key, revision: row.revision, from: "opening", to, patch, next },
        enqueueId: `${ctx.job.id}:${String(ctx.job.attempts)}:${String(row.revision)}`,
      });
    },
    tell: (reason) => tell(look, reason),
    decide: async (row) => {
      look.reading = await readBuild(scope);
      return decideLook((await questionOf(scope, look.reading, row, false)).input);
    },
    look: () => lookAt(scope, scope.key.issue),
  };
}

/** The parts of a split are created and followed; see `splitWork`. */
async function followSplit(look: Look): Promise<Step> {
  const { scope, ctx } = look;
  const { code, sentence, next } = await splitWork(scope, ctx, {
    move: (row, to, patch) => move(look, row, to, patch),
    tell: (reason) => tell(look, reason),
    look: (issue) => lookAt(scope, issue),
  });
  ctx.log.event(EVENT, { reason: code });
  return { kind: "done", summary: sentence, reason: code, followUps: [...next] };
}

/** Keeps the places in the line for whoever asks about them. Nothing is decided by them. */
async function tellPlaces(
  { scope, ctx }: Look,
  input: DecideLookInput,
  decision: LookDecision,
): Promise<void> {
  const starts = decision.kind === "plan" || decision.kind === "build";
  const places = placesOf(input, starts ? scope.key.issue : null);
  if (places === null) return;
  try {
    await scope.planning.items.savePlaces(scope.key, places);
  } catch (error) {
    ctx.log.event("build.places-unsaved.warn", { error: classifyError(error).retryClass });
  }
}

/** Decides and carries out until the job is over. */
async function visit(look: Look): Promise<OutcomeWithFollowUps> {
  const { scope, ctx } = look;
  for (let count = 0; count < MOST_VISITS; count += 1) {
    const row = await scope.planning.items.get(scope.key);
    let question = await questionOf(scope, look.reading, row, false);
    look.question = question;
    let decision = decideLook(question.input);
    if (
      (decision.kind === "plan" && decision.cause !== "interrupted") ||
      decision.kind === "build"
    ) {
      look.question = question = await questionOf(scope, look.reading, row, true);
      decision = decideLook(question.input);
    }
    if (writeModeOf(scope.host, scope.repo) !== "live") {
      const rankItem = question.facts.rank;
      const rank =
        rankItem !== null &&
        question.input.rows.every(({ row: other }) => other.issue === scope.key.issue)
          ? rankBuilds([rankItem], question.input.order)[0]?.place
          : undefined;
      ctx.log.event("build.shadow", {
        would: decision.kind,
        reason: decision.code,
        ...(rank === undefined ? {} : { rank }),
      });
      return { kind: "done", summary: `shadow: ${decision.sentence}`, reason: decision.code };
    }
    await tellPlaces(look, question.input, decision);
    const step =
      row?.state === "split" && decision.kind === "keep"
        ? await followSplit(look)
        : await carryOut(look, question, row, decision);
    if (step !== null) {
      const parent = row?.parentIssue ?? null;
      const ended = parent === null ? null : await scope.planning.items.get(scope.key);
      // The parent decides what comes after a part, so it hears of the end of each.
      if (parent !== null && ended !== null && finished(ended) && row !== null && !finished(row))
        return { ...step, followUps: [...(step.followUps ?? []), lookAt(scope, parent)] };
      return step;
    }
  }
  const row = await scope.planning.items.get(scope.key);
  // A saved build stays where it is until its pull request is opened.
  if (row !== null && holdsSlot(row) && row.result === null)
    await move(look, row, besideSlot(row), { reason: "build-paused" });
  return movedOn(look) ?? ignore(ctx, EVENT, "build-row-moved", "The issue changed meanwhile.");
}

/**
 * Looks at one issue, stores what it decided, and plans it when it is first.
 *
 * Invariants:
 * - Every decision is `decideLook`'s, from facts read in this job, and is made
 *   again after a run before its plan is used.
 * - A row changes only from the revision that was read. A job that lost its
 *   lease writes nothing.
 * - Whoever leaves the slot queues the next look in the same transaction, and
 *   whoever leaves the line queues one with its ending.
 * - An issue whose look fails is put out of the line for a while (`setAside`).
 * - In shadow mode one log line says what would be done: no row, no agent, no job.
 */
export const buildLookHandler: HandlerFactory = (deps) => async (ctx) => {
  const scope = await scopeOf(deps, ctx);
  if ("summary" in scope) return scope;
  const look: Look = { ...NOTHING_READ, scope, ctx };
  try {
    // Of an open pull request nothing is read first: the issue is read after it.
    const row = await scope.planning.items.get(scope.key);
    if (row?.state !== "open") look.reading = await readBuild(scope);
    return await visit(look);
  } catch (error) {
    if (writeModeOf(scope.host, scope.repo) !== "live") throw error;
    // The first error is the one to report, also when the row cannot be written either.
    const { issue } = scope.key;
    await setAside(look, error).catch(() => {
      ctx.log.event("build.look-unsaved", { issue });
    });
    const row = await scope.planning.items.get(scope.key).catch(() => undefined);
    if (row !== null || classifyError(error).retryClass !== "fatal") throw error;
    // No row remembers the issue, so the job itself comes back. A failed one would lose the label.
    ctx.log.event("build.look-error", { issue, error: error instanceof Error ? error.name : "" });
    const again = { ...lookAt(scope, issue), availableAt: after(scope.now(), REFUSED_MS) };
    const summary = "The look failed and is repeated later.";
    return { kind: "done", summary, reason: "build-look-failed", followUps: [again] };
  }
};
