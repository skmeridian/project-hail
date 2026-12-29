/** Opens the pull request of a saved build: the branch, the request, its holds, its label and its first job. */
import type {
  BuildItem,
  BuildItemPatch,
  BuildItemState,
  BuildResultFacts,
} from "../../core/buildItems.js";
import { MAX_RESULT_FACTS_BYTES } from "../../core/buildItems.js";
import {
  availableBuildRound,
  buildBranchName,
  buildMarker,
  decidePullStart,
} from "../../core/buildOpen.js";
import type { SeenPull } from "../../core/buildOpen.js";
import { TransientError } from "../../core/types.js";
import type { HandlerContext, NewJob } from "../../core/types.js";
import { isHostError, threadKeyFor } from "../../forge/types.js";
import type { PullRequest } from "../../forge/types.js";
import { formatIssueThreadKey } from "../../util/threadKey.js";
import { askedOnce } from "../../authz/roleReader.js";
import { changedPlanFiles } from "../build/baseMove.js";
import type { LookDecision } from "../build/decideLook.js";
import { mayClose } from "../build/mayClose.js";
import { createPlanFileReader } from "../build/planFiles.js";
import { pullRequestState } from "../build/pullState.js";
import { pullBody, pullTitle } from "../build/pullText.js";
import { planPaths, readPlanFiles } from "../build/validatePlan.js";
import { sharedBranch } from "../merge/ownBranch.js";
import type { PlanAnswer } from "../types.js";
import type { BuildScope } from "./buildFacts.js";
import type { BuildCheckout } from "./buildPorts.js";
import { NEW_BUILD } from "./buildStep.js";
import { ownershipLost } from "./common.js";
import { effect, isDone, markDone } from "./effect.js";
import { FIX_AUTHOR_EFFECT } from "./fixAuthor.js";
import { closedPatch, firstJob, mergedEnd } from "./followPull.js";
import { requireAbsent } from "./postAbsent.js";
import { activeStops, unansweredOffs } from "./stops.js";

/** The one pull request of a branch: thread of the issue, key `r<round>:<branch>`. */
export const BUILD_PULL_EFFECT = "build.pull";
/** Hail's opt-in label on it: thread of the issue, key the number of the pull request. */
export const BUILD_PULL_LABEL_EFFECT = "build.pull-label";

/** The next look when nothing else goes on, also after a crash. */
const RETRY_MS = 10 * 60_000;
const UNREAD_MS = 5 * 60_000;
const SHADOW_MS = 30 * 60_000;
/** The code host needs a moment to see which issues a new pull request closes. */
const CLOSES_SOON_MS = 60_000;
/** After this an empty answer counts as an answer. */
const CLOSES_KNOWN_MS = 10 * 60_000;
/** `opening` ends after this many looks, or this long, counted again from the moment the number is stored. */
export const MOST_OPENING_TRIES = 20;
export const OPENING_MS = 24 * 60 * 60_000;

/** What the look at the issue lends to this work. */
export interface OpenSteps {
  /** Writes the row from the revision that was read. False: it has moved on. */
  move(row: BuildItem, to: BuildItemState, patch: BuildItemPatch): Promise<boolean>;
  /** Into `opening`, only while a place is free as counted in the same transaction. False: none, or the row moved on. */
  take(row: BuildItem, patch: BuildItemPatch): Promise<boolean>;
  /** Leaves `opening` and queues `next`, both or neither. */
  leave(row: BuildItem, to: "open", patch: BuildItemPatch, next: NewJob): Promise<boolean>;
  /** Says a stored reason on the issue, once a round. */
  tell(reason: string): Promise<void>;
  /** Reads the issue again and decides again. */
  decide(row: BuildItem): Promise<LookDecision>;
  look(): NewJob;
}

export interface OpenEnd {
  readonly code: string;
  readonly sentence: string;
  readonly next: readonly NewJob[];
}

/** Null: the row was written, or the issue changed. Decide again. */
type End = OpenEnd | null;
type OpenDecision = Extract<LookDecision, { readonly kind: "open" }>;

const WITHDRAWN = new Error("the issue does not ask for its pull request any more");

/** A branch that others work from is never one of Hail's. */
const isShared = ({ settings }: BuildScope, branch: string, defaultBranch: string): boolean =>
  sharedBranch(
    { headBranch: branch, baseBranch: defaultBranch },
    branch === defaultBranch,
    settings.namedBranches,
  ) !== null;

const later = ({ now }: BuildScope, ms: number): Date => new Date(now().getTime() + ms);

const end = (code: string, sentence: string, next: readonly NewJob[] = []): OpenEnd => ({
  ...{ code, sentence, next },
});

const moved = (steps: OpenSteps): OpenEnd =>
  end("build-row-moved", "The issue changed meanwhile.", [steps.look()]);

/** Comes back later. Nothing is lost: the row says how far it came. */
async function pause(
  scope: BuildScope,
  steps: OpenSteps,
  row: BuildItem,
  ms: number,
  sentence: string,
): Promise<OpenEnd> {
  if (!(await steps.move(row, row.state, { nextTryAt: later(scope, ms) }))) return moved(steps);
  return end("build-opening", sentence);
}

async function finish(
  steps: OpenSteps,
  row: BuildItem,
  to: "stopped" | "done",
  code: string,
  sentence: string,
  patch: BuildItemPatch = {},
): Promise<OpenEnd> {
  const all = { reason: code, nextTryAt: null, unreadWaitAt: null, uncheckedSince: null, ...patch };
  if (!(await steps.move(row, to, all))) return moved(steps);
  await steps.tell(code);
  return end(code, sentence);
}

/**
 * A saved build has its place: takes the first free branch name and writes it
 * down. Whatever is sent later is found again by this name.
 */
export async function beginOpening(
  scope: BuildScope,
  steps: OpenSteps,
  row: BuildItem,
): Promise<End> {
  const name = await freeName(scope, row, row.round);
  if (name === "unread") throw new TransientError("the branches of the repository were not read");
  if (name === "used")
    return finish(steps, row, "stopped", "build-branch-names-used", "No branch name is free.");
  const patch = {
    ...{ ...name, reason: "build-opening", nextTryAt: later(scope, RETRY_MS) },
    ...{ unreadWaitAt: null, placeWaitAt: null, failure: null },
    ...{ uncheckedSince: scope.now(), uncheckedTries: 0 },
  };
  return (await steps.take(row, patch)) ? null : moved(steps);
}

/** A name is free when no branch has it now and no pull request ever had it. */
async function freeName(
  scope: BuildScope,
  row: BuildItem,
  first: number,
): Promise<{ readonly branch: string; readonly marker: string } | "used" | "unread"> {
  const { host, repo } = scope;
  const defaultBranch = await host.repo.defaultBranch(repo);
  const found = await availableBuildRound(row.issue, first, async (branch) => {
    if (isShared(scope, branch, defaultBranch)) return "taken";
    if ((await host.repo.branchHead(repo, branch)) !== null) return "taken";
    const pulls = await host.prs.list(repo, { headBranch: branch, state: "all" });
    return pulls.some((pull) => pull.headBranch === branch && !pull.headIsFork) ? "taken" : "free";
  });
  if (!found.known) return found.kind;
  const { round } = found;
  return { branch: buildBranchName(row.issue, round), marker: buildMarker(row.issue, round) };
}

/** The round of a name that {@link freeName} gave. */
const roundOf = (branch: string): number => Number(/-round-(\d+)$/u.exec(branch)?.[1] ?? 1);

/**
 * One look at an issue in state `opening`, in live mode.
 *
 * Invariants:
 * - Each step reads first what the code host shows and then makes at most one
 *   write. A worker may die between any two: the next look finds the branch,
 *   the pull request, the holds and the label again, and makes none twice.
 * - A pull request is Hail's only by its author's id, its marker, its branch in
 *   this repository and its base. Any other one is never taken over.
 * - Until Hail's label is on the pull request, the issue can still end it.
 *   The label stands before the first job.
 * - A row with a number has its holds: they are placed before the number is
 *   stored. However it ends, a person who sets the label by hand finds them.
 * - What a person took back (a label, a hold, the pull request) stays so.
 */
export async function openPull(
  scope: BuildScope,
  ctx: HandlerContext,
  steps: OpenSteps,
  started: BuildItem,
  decision: OpenDecision,
): Promise<End> {
  const { items } = scope.planning;
  const since = started.uncheckedSince ?? scope.now();
  const over =
    started.uncheckedTries >= MOST_OPENING_TRIES ||
    scope.now().getTime() - since.getTime() >= OPENING_MS;
  const counted = {
    ...{ uncheckedSince: since, uncheckedTries: started.uncheckedTries + 1 },
    ...{ nextTryAt: later(scope, RETRY_MS), unreadWaitAt: null },
  };
  if (!(await steps.move(started, "opening", counted))) return moved(steps);
  const read = async (): Promise<BuildItem | null> => {
    const row = await items.get(scope.key);
    return row?.state === "opening" ? row : null;
  };
  const row = await read();
  if (row === null) return moved(steps);
  const { branch, marker, result, resultFacts } = row;
  if (branch === null || marker === null || result === null || resultFacts === null)
    return finish(steps, row, "stopped", "build-result-lost", "The saved build is missing.");

  const pulls = await pullsOf(scope, row, branch);
  const facts = await seen(scope, pulls, marker);
  if (row.pullNumber === null) {
    // Its own one goes first into the row, with its holds, whatever comes next.
    const own = pulls[ownAt(facts)];
    if (own !== undefined && own.state !== "merged") return note(scope, ctx, steps, row, own);
  }
  const start = decidePullStart(
    { pullNumber: row.pullNumber, resultCommit: result.commit },
    {
      pull: { known: true, value: facts },
      branch: { known: true, value: await headOf(scope, branch) },
    },
  );
  if (over && start.action !== "merged" && start.action !== "stop") {
    const [pull] = row.pullNumber === null ? [] : pulls;
    if (pull !== undefined) await holdUnchecked(scope, ctx, row, pull);
    return finish(steps, row, "stopped", "build-opening-stuck", "It took too long.");
  }
  switch (start.action) {
    case "wait":
      return pause(scope, steps, row, UNREAD_MS, "The pull request is not to be seen yet.");
    case "merged": {
      const pull = pulls.find(({ ref }) => ref.number === start.number);
      if (pull === undefined) return moved(steps);
      const { to, code, sentence, patch } = await mergedEnd(scope, row, pull);
      return finish(steps, row, to, code, sentence, { ...patch, pullNumber: start.number });
    }
    case "stop": {
      if (start.reason !== "pull-closed")
        return finish(
          steps,
          row,
          "stopped",
          "build-branch-taken",
          "The branch has another commit.",
        );
      const [pull] = pulls;
      // A person may open it again and set the label.
      if (pull !== undefined) await holdUnchecked(scope, ctx, row, pull);
      return finish(steps, row, "stopped", "build-pull-closed", "A person closed it.", {
        ...closedPatch(scope),
      });
    }
    case "push":
    case "create": {
      if (decision.stop !== null) return withdrawn(steps, row, decision.stop);
      return start.action === "push"
        ? push(scope, ctx, steps, row, branch)
        : create(scope, ctx, steps, row, { branch, marker, facts: resultFacts });
    }
    case "adopt": {
      const pull = pulls.find(({ ref }) => ref.number === start.number);
      if (pull === undefined) return moved(steps);
      return present(scope, ctx, steps, row, pull, decision);
    }
  }
}

const PLACED_BY = { id: "", login: "" };

const threadOf = ({ deps }: BuildScope, { ref }: PullRequest): string =>
  threadKeyFor(ref, deps.forges.defaultForgeId);

/**
 * Writes down which commit Hail put on this pull request and which agents
 * wrote it, as before every later push. Consent asks for the commit, and
 * another agent is to review it.
 */
async function recordBuild(scope: BuildScope, row: BuildItem, pull: PullRequest): Promise<void> {
  const { result, resultFacts } = row;
  if (result === null) return;
  const { commit, base } = result;
  const key = {
    ...{ threadKey: threadOf(scope, pull), kind: FIX_AUTHOR_EFFECT },
    ...{ key: commit, head: commit },
  };
  const builders = resultFacts?.builders ?? [];
  const runners = builders.length > 0 ? [...builders] : ["unknown"];
  // It is only a note: when it was begun, it may be finished.
  const probe = () => Promise.resolve({ happened: true as const, value: undefined });
  const detail = { runners, startHead: base, commits: [commit], build: true };
  await markDone(scope.deps, scope, key, detail, probe);
}

/**
 * Places the holds and then stores the number, before anything else is done to
 * the pull request. A hold is placed once: one that a person lifted stays
 * lifted. The time counts from here.
 */
async function note(
  scope: BuildScope,
  ctx: HandlerContext,
  steps: OpenSteps,
  row: BuildItem,
  pull: PullRequest,
): Promise<End> {
  const { ref } = pull;
  await recordBuild(scope, row, pull);
  const holds = (row.resultFacts?.holds ?? []).filter(({ kind }) => kind === "concern");
  for (const [index, { text }] of holds.entries()) {
    await ctx.heartbeat();
    await scope.deps.holds.place(
      threadOf(scope, pull),
      `build:${String(index + 1)}`,
      text,
      PLACED_BY,
    );
  }
  const patch = {
    ...{ pullNumber: ref.number, pullState: "open" as const },
    ...{ uncheckedSince: scope.now(), uncheckedTries: 0 },
  };
  return (await steps.move(row, "opening", patch)) ? null : moved(steps);
}

/**
 * For an end before the label, which stands only after this check: what the
 * merge would close may never have been seen, and a person can still set the
 * label by hand.
 */
async function holdUnchecked(
  scope: BuildScope,
  ctx: HandlerContext,
  row: BuildItem,
  pull: PullRequest,
): Promise<void> {
  const labelKey = labelEffect(ctx, pull);
  if (await isDone(scope.deps, scope, labelKey)) return;
  const wrong = await closesWrong(scope, row, pull).catch((error: unknown) => {
    if (isHostError(error)) return "not yet" as const;
    throw error;
  });
  if (wrong === "no") return;
  await ctx.heartbeat();
  const text = wrong === "yes" ? CLOSES_OTHERS : CLOSES_UNKNOWN;
  await scope.deps.holds.place(threadOf(scope, pull), "build:closes", text, PLACED_BY);
}

const labelEffect = (ctx: HandlerContext, { ref }: PullRequest) => ({
  ...{ threadKey: ctx.job.threadKey, kind: BUILD_PULL_LABEL_EFFECT },
  key: String(ref.number),
});

/** The issue does not ask for it any more. A changed text makes a new plan; everything else ends it. */
async function withdrawn(
  steps: OpenSteps,
  row: BuildItem,
  { code, sentence }: { readonly code: string; readonly sentence: string },
): Promise<End> {
  if (code !== "build-plan-outdated" || row.pullNumber !== null)
    return finish(steps, row, "stopped", code, sentence);
  return again(steps, row, { reason: "build-plan" });
}

/** Back into the line for a new plan. The next build gets a branch of its own. */
async function again(steps: OpenSteps, row: BuildItem, patch: BuildItemPatch): Promise<End> {
  const all = { ...NEW_BUILD, branch: null, marker: null, nextTryAt: null, unreadWaitAt: null };
  return (await steps.move(row, "waiting", { ...all, ...patch })) ? null : moved(steps);
}

/** The pull requests that may be this row's: its own once the number is known, else all of the branch. */
async function pullsOf(
  { host, repo }: BuildScope,
  row: BuildItem,
  branch: string,
): Promise<readonly PullRequest[]> {
  if (row.pullNumber === null) {
    const all = await host.prs.list(repo, { headBranch: branch, state: "all" });
    return all.filter((pull) => pull.headBranch === branch);
  }
  try {
    return [await host.prs.get({ repo, number: row.pullNumber })];
  } catch (error) {
    if (isHostError(error, "not_found")) return [];
    throw error;
  }
}

async function seen(
  { deps, host, repo }: BuildScope,
  pulls: readonly PullRequest[],
  marker: string,
): Promise<SeenPull[]> {
  if (pulls.length === 0) return [];
  const base = await host.repo.defaultBranch(repo);
  const own = new Set(deps.self(repo.forgeId).accountIds.filter((id) => id !== ""));
  return pulls.map((pull) => ({
    number: pull.ref.number,
    marker: { known: true, value: pull.body.includes(marker) && pull.baseBranch === base },
    authorOwn:
      pull.author.id === undefined
        ? { known: false }
        : { known: true, value: own.has(pull.author.id) },
    headInRepo: { known: true, value: !pull.headIsFork },
    state: { known: true, value: pull.state },
  }));
}

/** Where Hail's own pull request is among them, or -1. */
const ownAt = (facts: readonly SeenPull[]): number =>
  facts.findIndex(({ marker, authorOwn, headInRepo }) =>
    [marker, authorOwn, headInRepo].every((fact) => fact.known && fact.value),
  );

async function headOf(
  { host, repo }: BuildScope,
  branch: string,
): Promise<{ readonly head: string } | null> {
  const head = await host.repo.branchHead(repo, branch);
  return head === null ? null : { head };
}

/**
 * Whether the issue still asks for the pull request, read again now, and the
 * row is still the one this look works on. A worker that slept through its
 * lease sends nothing under an old name.
 */
const stands = async (scope: BuildScope, steps: OpenSteps, row: BuildItem): Promise<boolean> => {
  const decided = await steps.decide(row);
  if (decided.kind !== "open" || decided.stop !== null) return false;
  const now = await scope.planning.items.get(scope.key);
  return now?.state === "opening" && now.revision === row.revision;
};

/**
 * Pushes the saved commit to the new branch.
 *
 * Invariant: only the commit that the row names, and only while the issue asks
 * for it and the base branch still fits.
 */
async function push(
  scope: BuildScope,
  ctx: HandlerContext,
  steps: OpenSteps,
  row: BuildItem,
  branch: string,
): Promise<End> {
  const { deps, host, repo, key } = scope;
  const { building } = deps.agentStep;
  const { result } = row;
  if (building === undefined || result === null)
    return pause(scope, steps, row, RETRY_MS, "Building is not set up in this worker.");
  const defaultBranch = await host.repo.defaultBranch(repo);
  if (isShared(scope, branch, defaultBranch))
    return finish(steps, row, "stopped", "build-branch-taken", "The branch belongs to others.");
  await ctx.heartbeat();
  const checkout = await building.checkouts.restore(
    {
      ...{ repo, baseSha: result.base, defaultBranch, issue: key.issue, round: row.round },
      threadKey: formatIssueThreadKey(key.forge, key.repoId, key.issue),
      ...{ jobId: ctx.job.id, planDigest: result.planDigest, signal: ctx.signal },
    },
    result.commit,
  );
  if (checkout === null)
    return finish(steps, row, "stopped", "build-result-lost", "The saved build is missing.");
  try {
    const fit = await baseFits(scope, row, checkout, defaultBranch);
    if (fit === "conflict") {
      const replans = row.replans + 1;
      if (replans > building.maxReplans(repo))
        return await finish(steps, row, "stopped", "build-base-conflict", "The base conflicts.");
      return await again(steps, row, { reason: "build-base-moved", replans });
    }
    if (fit === "untested" && !row.resultFacts?.holds.some(({ text }) => text === UNTESTED)) {
      // Said in the description, so it is stored before the pull request exists.
      const resultFacts = withHold(row.resultFacts, UNTESTED);
      return (await steps.move(row, "opening", { resultFacts })) ? null : moved(steps);
    }
    // The checkout took a while. This is the last look before something is sent.
    await ctx.heartbeat();
    if (!(await stands(scope, steps, row))) return null;
    const sent = await checkout.publish(branch, result.commit);
    switch (sent.kind) {
      case "pushed":
      case "already":
        ctx.log.event("build.pushed", { issue: key.issue, head: sent.head });
        return null;
      case "would-push":
        return await pause(scope, steps, row, SHADOW_MS, "Hail writes nothing now.");
      case "branch-taken": {
        const name = await freeName(scope, row, roundOf(branch) + 1);
        if (name === "unread" || name === "used" || roundOf(name.branch) - row.round >= 20)
          return await finish(
            ...([steps, row, "stopped", "build-branch-names-used"] as const),
            "No branch name is free.",
          );
        return (await steps.move(row, "opening", name)) ? null : moved(steps);
      }
      case "refused": {
        const rules = [...new Set(sent.violations.map(({ rule }) => rule))].slice(0, 20);
        const resultFacts = row.resultFacts === null ? null : { ...row.resultFacts, rules };
        const said = "Hail's own rules refuse the push.";
        return await finish(steps, row, "stopped", "build-push-refused", said, { resultFacts });
      }
      case "remote-refused": {
        if (sent.because === "merge-queue") throw new TransientError("the push was not accepted");
        const rules = [sent.because];
        const resultFacts = row.resultFacts === null ? null : { ...row.resultFacts, rules };
        const said = "The code host refuses the push.";
        return await finish(steps, row, "stopped", "build-push-denied", said, { resultFacts });
      }
      case "unknown":
        throw new TransientError("whether the push arrived is not known");
    }
  } finally {
    await checkout.release();
  }
}

const UNTESTED = "The base branch changed the same files, and no required check tests the merge.";
const CLOSES_OTHERS = "The code host would close other issues than this one.";
const CLOSES_UNKNOWN = "It is not known which issues the code host closes with this merge.";

/** Adds a hold within the size of the column. The words of the builder give way first. */
function withHold(facts: BuildResultFacts | null, text: string): BuildResultFacts | null {
  if (facts === null) return null;
  const all = { ...facts, holds: [...facts.holds, { kind: "concern" as const, text }] };
  if (Buffer.byteLength(JSON.stringify(all), "utf8") <= MAX_RESULT_FACTS_BYTES) return all;
  return { ...all, summary: "", tests: [] };
}

/** Whether the saved result may go onto the base as it is now. Nothing that moved: always. */
async function baseFits(
  { host, repo }: BuildScope,
  row: BuildItem,
  checkout: BuildCheckout,
  defaultBranch: string,
): Promise<"fits" | "untested" | "conflict"> {
  const { result } = row;
  const tip = await host.repo.branchHead(repo, defaultBranch);
  if (tip === null || result === null) throw new TransientError("the base branch was not read");
  if (tip === result.base) return "fits";
  const changed = await checkout.changed(result.commit);
  if (changed === null) throw new TransientError("the files of the saved build were not read");
  // Stored by `land` from an answer that passed the schema.
  const plan = row.plan as unknown as PlanAnswer | null;
  const paths = [...(plan === null ? [] : planPaths(plan)), ...changed.paths];
  const [before, now] = await Promise.all(
    [result.base, tip].map((at) => readPlanFiles(createPlanFileReader(host, repo, at), paths)),
  );
  const differ = changedPlanFiles(before ?? [], now ?? []);
  if (differ.ok && differ.value.length === 0) return "fits";
  const merge = await checkout.mergesCleanly(tip);
  if (merge === "unread") throw new TransientError("the merge with the base could not be tried");
  if (merge === "conflict") return "conflict";
  const required = await host.checks.requiredFor?.(repo, defaultBranch);
  return required !== undefined && required.checks.length > 0 ? "fits" : "untested";
}

/** Opens the pull request once, or finds the one that an earlier try opened. */
async function create(
  scope: BuildScope,
  ctx: HandlerContext,
  steps: OpenSteps,
  row: BuildItem,
  opened: { readonly branch: string; readonly marker: string; readonly facts: BuildResultFacts },
): Promise<End> {
  const { deps, host, repo, key, settings } = scope;
  const { branch, marker, facts } = opened;
  const view = await host.issueSource?.read({ repo, number: key.issue });
  if (view?.kind !== "issue") throw new TransientError("the issue was not read");
  const words: readonly string[] = Object.values(settings.tags);
  const tags = [...words, ...settings.holdMarkers];
  const known = <T>(value: T): { readonly ok: true; readonly value: T } => ({ ok: true, value });
  const { close } = mayClose({
    completion: known(facts.leftOut.length === 0 ? "full" : "partial"),
    ...{ outcome: known("built" as const), leftOut: known(facts.leftOut), parts: known([]) },
  });
  const base = await host.repo.defaultBranch(repo);
  const { internal, external } = deps.stages(repo);
  const { state } = pullRequestState(known(internal !== "off" || external !== "off"));
  const input = {
    ...{ head: branch, base, draft: state === "draft" && host.capabilities.drafts !== "none" },
    title: pullTitle({
      template: deps.agentStep.building?.titleTemplate(repo) ?? "{title} (#{issue})",
      ...{ issue: key.issue, issueTitle: view.issue.title, tags },
    }),
    body: pullBody({
      ...{ issue: key.issue, closes: close, facts, marker, tags },
      part:
        row.parentIssue === null || row.part === null
          ? null
          : { number: row.part, parent: row.parentIssue },
    }),
  };
  const mine = async (): Promise<PullRequest | null> => {
    const pulls = await pullsOf(scope, row, branch);
    return pulls[ownAt(await seen(scope, pulls, marker))] ?? null;
  };
  const effectKey = {
    ...{ threadKey: ctx.job.threadKey, kind: BUILD_PULL_EFFECT },
    key: `r${String(row.round)}:${branch}`,
  };
  await ctx.heartbeat();
  try {
    const made = await effect(
      ...([deps, ctx, scope, effectKey] as const),
      () => host.prs.create(repo, input),
      async () => {
        const found = await mine();
        if (found !== null) return { happened: true, value: found };
        await requireAbsent(deps, effectKey);
        return { happened: false };
      },
      async () => {
        if (!(await stands(scope, steps, row))) throw WITHDRAWN;
      },
    );
    if (made.status === "not-owned") throw ownershipLost();
    if (made.status === "shadowed")
      return await pause(scope, steps, row, SHADOW_MS, "Hail writes nothing now.");
    if (made.status === "done") return await note(scope, ctx, steps, row, made.value);
    // It was opened, and the list does not show it yet.
    return await pause(scope, steps, row, UNREAD_MS, "The pull request is not to be seen yet.");
  } catch (error) {
    if (error === WITHDRAWN) return null;
    if (!isHostError(error)) throw error;
    // "It exists already" is one of these answers, so the code host is asked before it counts as a no.
    if (error.kind === "validation" || error.kind === "conflict") {
      const found = await mine();
      if (found !== null) return note(scope, ctx, steps, row, found);
      // Right after a push the code host may not know the branch yet.
      if (row.uncheckedTries < 5)
        return pause(scope, steps, row, UNREAD_MS, "The code host did not take it yet.");
    } else if (!["forbidden", "not_found", "protected_branch"].includes(error.kind)) throw error;
    ctx.log.event("build.pull-refused", { issue: key.issue, error: error.kind });
    return finish(steps, row, "stopped", "build-pull-refused", "The code host refuses it.");
  }
}

/** The pull request exists: its holds, its label, the word on the issue, and its first job. */
async function present(
  scope: BuildScope,
  ctx: HandlerContext,
  steps: OpenSteps,
  row: BuildItem,
  pull: PullRequest,
  { stop }: OpenDecision,
): Promise<End> {
  const { deps, host, repo, key, settings } = scope;
  const target = { kind: "pr" as const, repo, number: pull.ref.number };
  const threadKey = threadOf(scope, pull);
  const { consent } = settings;
  const label = consent.mode === "label" ? consent.label : null;
  const labelKey = labelEffect(ctx, pull);
  const declined = async (): Promise<OpenEnd> => {
    await holdUnchecked(scope, ctx, row, pull);
    return finish(steps, row, "stopped", "build-pull-declined", "A person does not want it.");
  };
  /** A person said `off` on the pull request, or somebody whose role is not known did. */
  const off = async (): Promise<boolean> => {
    const about = { repo, pr: { repo, number: pull.ref.number }, settings };
    const permissions = askedOnce(deps.permissions(repo.forgeId));
    const comments = await host.comments.list(target);
    return (
      (await activeStops(deps, threadKey)).length > 0 ||
      (await unansweredOffs(deps, { ...about, permissions }, threadKey, comments)).length > 0
    );
  };
  if (await off()) return declined();

  const labelled = label !== null && (await isDone(deps, scope, labelKey));
  if (!labelled) {
    // Up to here the issue can still end it. The pull request stays as it is, without a label.
    if (stop !== null) {
      await holdUnchecked(scope, ctx, row, pull);
      return withdrawn(steps, row, stop);
    }
    const wrong = await closesWrong(scope, row, pull);
    if (wrong === "not yet") {
      return pause(scope, steps, row, CLOSES_SOON_MS, "Which issues it closes is not known yet.");
    }
    if (wrong === "yes") {
      await ctx.heartbeat();
      await deps.holds.place(threadKey, "build:closes", CLOSES_OTHERS, PLACED_BY);
    }
  }
  let fresh = false;
  if (label !== null && !labelled) {
    const { labels } = host;
    if (labels === undefined) throw new TypeError("the code host has no labels to opt in with");
    await ctx.heartbeat();
    try {
      const set = await effect(
        ...([deps, ctx, scope, labelKey] as const),
        () => labels.add(target, [label]),
        async () => {
          // Also when it is gone again: it was there once, and a person took it off.
          const at = await host.editHistory?.labelAddedAt(target, label);
          if (typeof at === "string" || pull.labels.includes(label))
            return { happened: true, value: undefined };
          await requireAbsent(deps, labelKey);
          return { happened: false };
        },
        async () => {
          if (!(await stands(scope, steps, row)) || (await off())) throw WITHDRAWN;
        },
      );
      if (set.status === "not-owned") throw ownershipLost();
      if (set.status === "shadowed")
        return await pause(scope, steps, row, SHADOW_MS, "Hail writes nothing now.");
      fresh = set.status === "done";
    } catch (error) {
      if (error === WITHDRAWN) return null;
      throw error;
    }
  }

  const now = await host.prs.get(pull.ref);
  // Closed or merged: the next look says so.
  if (now.state !== "open") return null;
  if (label !== null && !now.labels.includes(label)) {
    // Set a moment ago, so the answer may be an older one. At the next look it is a person's no.
    if (fresh) return pause(scope, steps, row, UNREAD_MS, "The label is not to be seen yet.");
    return declined();
  }
  await steps.tell("build-open");
  const last = await scope.planning.items.get(key);
  if (last?.state !== "opening") return moved(steps);
  if (await off()) return declined();
  const patch = {
    ...{ reason: "build-open", nextTryAt: later(scope, 30 * 60_000), unreadWaitAt: null },
    ...{ uncheckedSince: null, uncheckedTries: 0 },
  };
  if (!(await steps.leave(last, "open", patch, firstJob(scope, pull)))) return moved(steps);
  return end("build-open", "The pull request is open.");
}

/** Whether the merge would close another issue than this one, or not this one although it says so. */
async function closesWrong(
  { host, repo, key, now }: BuildScope,
  row: BuildItem,
  pull: PullRequest,
): Promise<"yes" | "no" | "not yet"> {
  if (host.prs.closes === undefined) return "no";
  const expected = pull.body.startsWith("Closes #");
  let found: readonly { readonly repo: string; readonly number: number }[];
  try {
    found = await host.prs.closes(pull.ref);
  } catch (error) {
    // A list that is not complete may hold any issue.
    if (isHostError(error, "truncated")) return "yes";
    throw error;
  }
  const slug = repo.slug.toLowerCase();
  const others = found.some((one) => one.number !== key.issue || one.repo.toLowerCase() !== slug);
  if (others) return "yes";
  if (found.length > 0) return expected ? "no" : "yes";
  // Right after the opening an empty list says nothing yet.
  const since = row.uncheckedSince?.getTime() ?? 0;
  if (now().getTime() - since < CLOSES_KNOWN_MS) return "not yet";
  return expected ? "yes" : "no";
}
