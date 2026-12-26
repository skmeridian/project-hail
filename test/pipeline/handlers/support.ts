/**
 * The world of the review and fix handler tests: the handler harness with
 * one opted-in pull request, and a way to call a handler directly so a test
 * can look at the outcome and its follow-up jobs before the worker stores them.
 */
import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import type { HandlerContext, Job, JobKind, Lease } from "../../../src/core/types.js";
import { LeaseLostError } from "../../../src/core/types.js";
import type { Actor, PrRef, PullRequest } from "../../../src/forge/types.js";
import type { LoopQuestion, LoopVerdict, StageMode } from "../../../src/pipeline/handlers/deps.js";
import type { AgentFakeOptions } from "./agentFakes.js";
import { ALICE, BOT, MONA, createHarness } from "./harness.js";
import { assertTold } from "./told.js";

export * from "./agentFakes.js";

export const THREAD = "octo-org/widgets#7";

/** Options for {@link world}. */
export interface WorldOptions extends AgentFakeOptions {
  readonly stages?: { readonly internal?: StageMode; readonly external?: StageMode };
  /** The pull request's author; alice (trusted) unless stated. */
  readonly author?: Actor;
  readonly headIsFork?: boolean;
  /** The head branch and commit, for tests over a real repository. */
  readonly head?: { readonly branch: string; readonly sha: string; readonly cloneUrl: string };
  readonly title?: string;
  readonly body?: string;
  readonly files?: readonly { readonly path: string; readonly patch: string }[];
  readonly markerNamespace?: string | null;
  /** The check Hail publishes for its reviews; none unless stated. */
  readonly reviewCheck?: string;
  /** False: a code host that does not say who changed a review's text. */
  readonly reviewTexts?: boolean;
  /** Whom a notice mentions; nobody unless stated. */
  readonly mentions?: { readonly people: readonly string[]; readonly teams: readonly string[] };
}

/** Builds the harness with pull request 7 by a trusted author, opted in by a maintainer. */
export function world(options: WorldOptions = {}) {
  const harness = createHarness({
    stages: { internal: "required", external: "required", ...options.stages },
    agent: options,
    host: {
      ...(options.head === undefined ? {} : { cloneUrl: options.head.cloneUrl }),
      services: { reviewTexts: options.reviewTexts ?? true },
    },
    settings: {
      ...(options.markerNamespace === undefined
        ? {}
        : { markerNamespace: options.markerNamespace }),
      ...(options.reviewCheck === undefined ? {} : { reviewCheck: options.reviewCheck }),
      ...(options.mentions === undefined ? {} : { mentions: options.mentions }),
    },
  });
  const { host, clock, log, agent } = harness;
  const files = options.files ?? [
    {
      path: "src/widget.ts",
      patch: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n const c = 3;",
    },
  ];
  const pull = harness.addOptedInPr({
    number: 7,
    author: options.author ?? ALICE,
    title: options.title ?? "Add a widget",
    body: options.body ?? "Adds the widget.",
    headIsFork: options.headIsFork ?? false,
    ...(options.head === undefined
      ? {}
      : { headBranch: options.head.branch, headSha: options.head.sha }),
    files: files.map((file) => ({ ...file, status: "modified" as const })),
  });
  const pr: PrRef = pull.ref;
  if (harness.threadKey(pr) !== THREAD) throw new Error("the fake's pull request is not thread 7");

  /** The loop governor: every question it was asked, and what it answers next. */
  const governor: { readonly questions: LoopQuestion[]; next: LoopVerdict } = {
    questions: [],
    next: { action: "continue" },
  };
  harness.governor = (question) => {
    governor.questions.push(question);
    return governor.next;
  };
  agent.fixCheckouts.onPushed = (head) => {
    host.pushHead(pr, head);
  };

  agent.sync.onPushed = (head) => {
    host.pushHead(pr, head);
  };

  let jobs = 0;
  /** A handler context for a new claimed job of `kind` on the thread. */
  const context = (kind: JobKind, payload: Job["payload"] = {}): HandlerContext => {
    jobs += 1;
    const id = String(jobs);
    const lease: Lease = { jobId: id, workerId: "worker-1", attempt: 1, token: `token-${id}` };
    const at = clock.now();
    return {
      job: {
        id,
        kind,
        dedupeKey: `${THREAD}:${kind}`,
        threadKey: THREAD,
        payload,
        state: "claimed",
        attempts: 1,
        availableAt: at,
        claimedBy: lease.workerId,
        claimedAt: at,
        heartbeatAt: at,
        lastActivityAt: null,
        finishedAt: null,
        error: null,
        outcome: null,
        deliveryId: null,
        createdAt: at,
      },
      lease,
      heartbeat: () =>
        harness.effects.leaseLost ? Promise.reject(new LeaseLostError()) : Promise.resolve(),
      activity: () => undefined,
      log,
      signal: new AbortController().signal,
      clock,
    };
  };

  return {
    harness,
    deps: harness.deps,
    clock,
    host,
    pr,
    log,
    governor,
    context,
    effects: harness.effects,
    agent,
    agents: agent.agents,
    verdicts: agent.verdicts,
    steps: agent.steps,
    budget: agent.budget,
    breakers: agent.breakers,
    checkouts: agent.checkouts,
    unpushedCheckouts: agent.unpushedCheckouts,
    fixCheckouts: agent.fixCheckouts,
    sync: agent.sync,
    runs: agent.runs,
    exhaustions: agent.exhaustions,
    pull: (): PullRequest => host.peekPr(pr),
    head: (): string => host.peekPr(pr).headSha,
    waits: () => harness.waits.list(THREAD),
    /** Bodies of the comments the bot posted on the pull request. */
    posted: (): string[] =>
      host
        .peekComments({ kind: "pr", ...pr })
        .filter((comment) => comment.author.id === BOT.id)
        .map((comment) => comment.body),
    /** Withdraws consent as a human would: the label is removed. */
    revokeConsent: (): void => host.editPr(pr, { labels: [] }, MONA),
  };
}

/** The world a test works in. */
export type World = ReturnType<typeof world>;

/** The follow-up jobs of an outcome, as `kind` strings. */
export function followUpKinds(outcome: OutcomeWithFollowUps): string[] {
  notices(outcome);
  return (outcome.followUps ?? []).map((job) => job.kind);
}

/** The notice jobs of an outcome, each of which must carry what its stop wrote. */
export function notices(outcome: OutcomeWithFollowUps): Job["payload"][] {
  const payloads = (outcome.followUps ?? [])
    .filter((job) => job.kind === "run.notice")
    .map((job) => job.payload);
  payloads.forEach(assertTold);
  return payloads;
}

/** Lists an account as an external reviewer of the repository, by its id. */
export function listReviewer(w: World, id: string): void {
  const { settings } = w.harness;
  if (settings === null) throw new Error("the repository has no settings");
  w.harness.settings = { ...settings, externalReviewerIds: [id] };
}
