/** One build of an issue whose turn it is: from the row to `runBuild`, and from its end back to the row. */
import type {
  BuildItem,
  BuildItemPatch,
  BuildItemState,
  BuildResultFacts,
} from "../../core/buildItems.js";
import { MAX_RESULT_FACTS_BYTES } from "../../core/buildItems.js";
import type { HandlerContext } from "../../core/types.js";
import { redact } from "../../util/redact.js";
import { formatIssueThreadKey } from "../../util/threadKey.js";
import { changedPlanFiles } from "../build/baseMove.js";
import type { PlanApproval } from "../build/concerns.js";
import { judgePlanOnBaseMove } from "../build/judgePlan.js";
import { createPlanFileReader } from "../build/planFiles.js";
import { pullTitle } from "../build/pullText.js";
import { planPaths, readPlanFiles } from "../build/validatePlan.js";
import { buildRunId } from "../stores/buildAnswers.js";
import type { BuildAnswer, PlanAnswer } from "../types.js";
import { checkBuild } from "./buildCheck.js";
import { createBuildCheckPorts } from "./buildCheckPorts.js";
import type { BuildQuestion, BuildScope } from "./buildFacts.js";
import { runBuild } from "./buildRun.js";
import type { BuildEnd } from "./buildRun.js";
import { createBuildTurns } from "./buildTurn.js";
import { trustedComments } from "./planPrompt.js";
import type { PlanStop } from "./planRun.js";
import { agentStepDeps } from "./ports.js";

/** Nothing about the issue was wrong; the next look comes after this. */
const RETRY_MS = 10 * 60_000;
const INTERRUPTED_MS = [RETRY_MS, 3 * RETRY_MS, 6 * RETRY_MS] as const;
/** No agent may run, or no budget is left: a person changes that, or a new day does. */
const REFUSED_MS = 6 * RETRY_MS;

const after = (at: Date, ms: number): Date => new Date(at.getTime() + ms);

/** After this many tries a person is asked, also when the time was restarted again and again. */
const MOST_UNCHECKED = 20;

/** Whether the host has tried for too long to find out about a build. `row` is before this try. */
function triedEnough(
  { uncheckedSince, uncheckedTries }: BuildItem,
  now: Date,
  waitMs: number,
): boolean {
  const since = uncheckedSince ?? now;
  return now.getTime() - since.getTime() >= waitMs || uncheckedTries + 1 >= MOST_UNCHECKED;
}

/** A new plan begins its build from nothing. */
export const NEW_BUILD = {
  ...{ buildTurn: null, buildBase: null, uncheckedSince: null, uncheckedTries: 0 },
  ...{ result: null, resultFacts: null },
} as const;
/** What a real end leaves of a build: the limits count again from 0. */
export const NO_BUILD = { ...NEW_BUILD, turnsBegun: 0, runsLost: 0 } as const;

/** How a build step leaves the row. The look carries it out, in one write with the next look. */
export type BuildStepEnd =
  /** The row moved on, or something was written: decide again. */
  | { readonly kind: "again" }
  /** The build is saved, or waits. Nobody is told, unless `tell`. */
  | {
      readonly kind: "leave";
      readonly to: BuildItemState;
      readonly patch: BuildItemPatch;
      readonly reason: string;
      readonly sentence: string;
      readonly tell: boolean;
    }
  /** A real attempt that failed. The two limits of attempts count it. */
  | { readonly kind: "failed"; readonly reason: string }
  /** A fact about the issue could not be read before the build began. */
  | { readonly kind: "unread"; readonly reason: string; readonly sentence: string };

export interface BuildStepTools {
  readonly scope: BuildScope;
  readonly ctx: HandlerContext;
  /** Writes the row from the revision that was read. */
  readonly move: (row: BuildItem, to: BuildItemState, patch: BuildItemPatch) => Promise<boolean>;
  /** Reads the issue again and puts the question together from it. */
  readonly reread: (row: BuildItem) => Promise<BuildQuestion>;
  readonly checkStop: (textDigest: string) => () => Promise<PlanStop | null>;
  /** Labels that a maintainer set; null when who set one is not known. */
  readonly chosenLabels: (question: BuildQuestion) => readonly string[] | null;
  /** This job holds the slot now. */
  readonly holds: () => void;
  /** This job started an agent, so its error was paid for. */
  readonly asked: () => void;
  readonly approval: (row: BuildItem) => PlanApproval | null;
}

const AGAIN: BuildStepEnd = { kind: "again" };

/** Whose turns the builds of the repository used, oldest first. */
function buildTurnsOf({ input }: BuildQuestion): string[] {
  return input.rows
    .flatMap(({ row }) => (row.buildTurn === null ? [] : [row.buildTurn]))
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .map((turn) => turn.of);
}

/**
 * Builds the issue, or goes on with its build.
 *
 * Invariants:
 * - A build that began keeps its base until it comes to an end, also over a
 *   wait: the paid answer and its work belong to that commit. Only a build
 *   that has none yet asks whether the plan still fits the tip.
 * - The first turn of the agent is counted in the row before it begins. So
 *   the limit holds after an error too, whoever threw it.
 * - Everything that ends a build is decided from the row as it is afterwards.
 */
export async function buildStep(
  tools: BuildStepTools,
  question: BuildQuestion,
  row: BuildItem,
): Promise<BuildStepEnd> {
  const { scope, ctx, move } = tools;
  const { host, repo, key, build, deps } = scope;
  const { items } = scope.planning;
  const { building } = deps.agentStep;
  const role = building?.settingsFor(repo) ?? null;
  if (building === undefined || role === null)
    return {
      ...{ kind: "leave", to: "ready", reason: "build-no-agent", tell: true },
      patch: { nextTryAt: after(scope.now(), REFUSED_MS), uncheckedSince: null },
      sentence: "No agent is configured to build.",
    };
  const { textDigest, comments } = question.facts;
  const view = await issueText(tools);
  if (view === null || !textDigest.ok || !comments.ok)
    return unread("issue-facts-unread", "The issue or its comments could not be read.");
  const brief = trustedComments(comments.value);
  if (brief.kind === "unread") return unread("issue-facts-unread", brief.reason);
  const { planDigest, planBase } = row;
  // Stored by `land` from an answer that passed the schema.
  const plan = row.plan as unknown as PlanAnswer | null;
  if (plan === null || planDigest === null || planBase === null)
    return { kind: "failed", reason: "build-plan-unusable" };

  // It was built and saved already, and only waited since. Nothing is built twice.
  if (row.result !== null && row.result.planDigest === planDigest) {
    await move(row, "building", { reason: "build-saved", nextTryAt: null, unreadWaitAt: null });
    return AGAIN;
  }

  const branch = await host.repo.defaultBranch(repo);
  let base = row.buildBase;
  if (base === null) {
    base = await host.repo.branchHead(repo, branch);
    if (base === null) return unread("build-base-unread", "The base branch could not be read.");
    if (base !== planBase && !(await stillFits(scope, row, plan, planBase, base))) {
      const patch = { reason: "build-base-moved", replans: row.replans + 1, ...NEW_BUILD };
      await move(row, "waiting", { ...patch, nextTryAt: null, unreadWaitAt: null });
      return AGAIN;
    }
  }
  if (row.state !== "building") {
    // Only time in which it was tried counts, not a night without a worker. The tries stay counted.
    const due = row.nextTryAt?.getTime() ?? 0;
    const late = scope.now().getTime() - due > RETRY_MS;
    const patch = {
      ...{ reason: "build-building", nextTryAt: null, unreadWaitAt: null },
      ...(late ? { uncheckedSince: null } : {}),
    };
    if (!(await move(row, "building", patch))) return AGAIN;
  }
  tools.holds();

  const base0 = base;
  /** The row while this build holds it. An error, when it is somebody else's by now. */
  const note = async (patch: (held: BuildItem) => BuildItemPatch): Promise<void> => {
    const held = await items.get(key);
    if (held?.state !== "building" || !(await move(held, "building", patch(held))))
      throw new Error("the issue is not being built by this job any more");
  };
  const nonce = deps.agentStep.newNonce();
  const checkStop = tools.checkStop(textDigest.value);
  const subject = pullTitle({
    ...{ template: building.titleTemplate(repo), issue: key.issue, issueTitle: view.title },
    tags: Object.values(scope.settings.tags),
  });
  const maxChangedLines = building.maxChangedLines(repo);
  const turns = createBuildTurns({
    ...{ deps: agentStepDeps(deps), ctx, repo, checkouts: building.checkouts, settings: role },
    request: {
      ...{ repo, baseSha: base, defaultBranch: branch, issue: key.issue, round: row.round },
      threadKey: formatIssueThreadKey(key.forge, key.repoId, key.issue),
      ...{ jobId: ctx.job.id, planDigest, signal: ctx.signal },
    },
    ...{ labels: tools.chosenLabels(question), turns: buildTurnsOf(question), nonce, checkStop },
    prompt: {
      issue: { title: view.title, description: view.body, comments: brief.comments },
      ...{ template: role.template, maxDataChars: role.maxDataChars, nonce, plan },
      maxChangedLines,
    },
    onTurn: async (of) => {
      await note(() => ({ buildTurn: { of, at: scope.now() } }));
      tools.asked();
    },
    scanPush: (diff) => building.scanPush(repo, diff),
  });
  const runId = buildRunId({
    ...{ forge: key.forge, repoId: key.repoId, issue: key.issue, round: row.round },
    ...{ base, planDigest, attempt: row.attempts },
  });
  const answers = building.answers(
    { forge: key.forge, repoId: key.repoId, issue: key.issue },
    runId,
  );
  const { ask, commit, secrets, keep, resume, close } = turns;
  const end = await runBuild(
    {
      ...{ nonce, corrections: building.corrections(repo) },
      planTest: plan.test === undefined ? null : { file: plan.test.file, name: plan.test.name },
    },
    {
      ...{ ...answers, ask, commit, secrets, keep, resume, close, checkStop },
      began: () =>
        note((held) => ({
          ...{ turnsBegun: held.turnsBegun + 1, buildBase: base0 },
          ...{ uncheckedSince: null, uncheckedTries: 0 },
        })),
      notBegun: () => note((held) => ({ turnsBegun: Math.max(0, held.turnsBegun - 1) })),
      check: async (built, tests) =>
        checkBuild(
          createBuildCheckPorts({
            checkout: await turns.checkout(),
            ...{ rules: build.concerns, approval: tools.approval(row), planDigest },
            planText: `${view.title}\n${view.body}\n${plan.change}`,
            labels: async () => (await tools.reread(row)).facts.labels,
            isTestFile: (path) => building.isTestFile(repo, path),
            ...{ neverDocumentation: build.neverDocumentation, maxChangedLines },
            signal: ctx.signal,
          }),
          built,
          tests,
        ),
      save: async (built) => (await turns.checkout()).save(built, subject),
    },
  );
  const held = await items.get(key);
  if (held?.state !== "building") return AGAIN;
  return afterBuild(scope, held, end, { base, planDigest });
}

const unread = (reason: string, sentence: string): BuildStepEnd => ({
  ...{ kind: "unread", reason, sentence },
});

async function issueText({ scope }: BuildStepTools) {
  const { issueSource } = scope.host;
  const read = await issueSource?.read({ repo: scope.repo, number: scope.key.issue });
  if (read?.kind !== "issue" || !read.issue.body.known) return null;
  return { title: read.issue.title, body: read.issue.body.value };
}

/** Whether the plan may be built on the tip. A file that cannot be compared makes a new plan, up to the limit. */
async function stillFits(
  { host, repo, deps }: BuildScope,
  row: BuildItem,
  plan: PlanAnswer,
  from: string,
  tip: string,
): Promise<boolean> {
  const paths = planPaths(plan);
  const [before, now] = await Promise.all(
    [from, tip].map((commit) => readPlanFiles(createPlanFileReader(host, repo, commit), paths)),
  );
  const changed = changedPlanFiles(before ?? [], now ?? []);
  const digest = { ok: true, value: row.planDigest ?? "" } as const;
  return (
    judgePlanOnBaseMove({
      ...{ moved: { ok: true, value: true }, approval: { ok: true, value: null }, digest },
      // The evidence is quoted from files that are among the compared ones.
      ...{ evidenceUnchanged: { ok: true, value: true }, changedNamedFiles: changed },
      replans: row.replans,
      maxReplans: deps.agentStep.building?.maxReplans(repo) ?? 0,
    }).outcome === "keep"
  );
}

/** The end of a build that a person has to hear of, with the builder's own words. */
const NOT_BUILT = {
  blocked: ["question", "build-agent-blocked", "The builder found something in its way."],
  "too-large": ["stopped", "build-agent-too-large", "The change is too large for one request."],
  "no-change": ["done", "build-no-change", "The builder found nothing left to do."],
} as const;

function afterBuild(
  { build, now }: BuildScope,
  row: BuildItem,
  end: BuildEnd,
  used: { readonly base: string; readonly planDigest: string },
): BuildStepEnd {
  const later = (ms: number): Date => after(now(), ms);
  const leave = (
    to: BuildItemState,
    reason: string,
    sentence: string,
    patch: BuildItemPatch,
    tell = false,
  ): BuildStepEnd => ({ kind: "leave", to, reason, sentence, patch, tell });
  switch (end.kind) {
    case "saved": {
      const { commit, answer, proof, holds, runners } = end;
      const saved = { commit, ...used };
      const facts = factsOf(answer, {
        proof: { outcome: proof.outcome, reason: proof.reason },
        holds: holds.map(({ kind, text }) => ({ kind, text })),
        builders: runners,
      });
      return leave("building", "build-saved", "The build is saved.", {
        ...NO_BUILD,
        // Kept: after a wait the same build is found again instead of a new one on another base.
        ...{ buildBase: used.base, result: { saved, at: now() }, resultFacts: facts },
        ...{ nextTryAt: null, unreadWaitAt: null, failure: null },
      });
    }
    case "not-built": {
      const { answer } = end;
      if (answer.outcome === "built") return { kind: "failed", reason: "build-no-commit" };
      const [to, reason, sentence] =
        answer.outcome === "no-change" && answer.completion === "partial"
          ? (["stopped", "build-no-change-partial", "The builder left work open."] as const)
          : NOT_BUILT[answer.outcome];
      const completion = answer.outcome === "no-change" ? { completion: answer.completion } : {};
      const patch = { ...NO_BUILD, resultFacts: factsOf(answer), nextTryAt: null, ...completion };
      return leave(to, reason, sentence, patch, true);
    }
    case "failed":
      return { kind: "failed", reason: end.code };
    case "refused": {
      const none = { summary: "", leftOut: [], tests: [], proof: null, holds: [] };
      const patch = { ...NO_BUILD, resultFacts: { ...none, rules: cut(end.rules, 20, 100) } };
      const said = "Hail does not take this build.";
      return leave("stopped", end.code, said, { ...patch, nextTryAt: null }, true);
    }
    case "stopped":
    case "base-gone": {
      // The person's word is read again, and so is the tip of the branch. Neither is an attempt.
      const gone = end.kind === "base-gone";
      const patch = gone ? { buildBase: null, uncheckedSince: null } : {};
      const reason = gone ? "build-base-moved" : "build-ready";
      // The code host may name a tip that git does not hand out yet, so that one is not asked at once.
      const nextTryAt = gone ? later(RETRY_MS) : null;
      return leave("ready", reason, "It is decided again.", { ...patch, nextTryAt });
    }
    case "no-agent": {
      const reason = end.refusal.kind === "budget" ? "build-no-budget" : "build-no-agent";
      const patch = { nextTryAt: later(REFUSED_MS), uncheckedSince: null };
      return leave("ready", reason, "No agent may build now.", patch, true);
    }
    case "interrupted": {
      const wait = INTERRUPTED_MS[Math.min(row.turnsBegun, INTERRUPTED_MS.length) - 1] ?? RETRY_MS;
      return leave("ready", end.code, "The builder was interrupted.", { nextTryAt: later(wait) });
    }
    case "unchecked": {
      const since = row.uncheckedSince ?? now();
      if (triedEnough(row, now(), build.unreadWaitMs)) {
        const patch = { ...NO_BUILD, nextTryAt: null };
        return leave("question", end.code, "The checks cannot be carried out.", patch, true);
      }
      const tries = { uncheckedSince: since, uncheckedTries: row.uncheckedTries + 1 };
      const patch = { ...tries, nextTryAt: later(RETRY_MS) };
      return leave("ready", end.code, "The checks could not be read.", patch);
    }
  }
}

const cut = (all: readonly string[], most: number, chars: number): string[] =>
  all.slice(0, most).map((one) => Array.from(one).slice(0, chars).join(""));

/** The holds within a bound. What is cut off is said, and a hold of every kind stays. */
function fewer(holds: BuildResultFacts["holds"]): BuildResultFacts["holds"] {
  const concerns = holds.filter(({ kind }) => kind === "concern");
  const others = holds.filter(({ kind }) => kind !== "concern").slice(0, 10);
  const more = concerns.length - 20;
  const rest = more > 0 ? [{ kind: "concern", text: `And ${String(more)} more.` } as const] : [];
  return [...others, ...concerns.slice(0, 20), ...rest];
}

/** What is kept of a build for people and for the pull request, within the size of its column. */
function factsOf(
  { summary, leftOut, tests }: BuildAnswer,
  more: Partial<Pick<BuildResultFacts, "proof" | "holds" | "builders">> = {},
): BuildResultFacts {
  const facts = (chars: number): BuildResultFacts => {
    const short = (text: string): string => cut([redact(text)], 1, chars).join("");
    const { proof = null, holds = [], builders } = more;
    return {
      ...{ summary: short(summary), leftOut: leftOut.slice(0, 20).map(short), rules: [] },
      tests: tests.slice(0, 20).map(({ file, name }) => ({ file: short(file), name: short(name) })),
      proof: proof === null ? null : { outcome: proof.outcome, reason: short(proof.reason) },
      holds: fewer(holds).map(({ kind, text }) => ({ kind, text: short(text) })),
      ...(builders === undefined ? {} : { builders }),
    };
  };
  for (const chars of [2_000, 300, 60]) {
    const kept = facts(chars);
    if (Buffer.byteLength(JSON.stringify(kept), "utf8") <= MAX_RESULT_FACTS_BYTES) return kept;
  }
  // That something is left out decides whether the issue may be closed, so it is never lost.
  const short = leftOut.length === 0 ? [] : ["Some of the work was left out."];
  return { ...facts(20), leftOut: short, tests: [] };
}
