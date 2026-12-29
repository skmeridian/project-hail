import { DEFAULT_PERMISSION_MATRIX } from "../../../src/authz/matrix.js";
import { MemoryBuildItemStore } from "../../fakes/memoryBuildItems.js";
import { MemoryShadowDecisions } from "../../fakes/memoryShadowDecisions.js";
import { MemoryMergeLine } from "../../fakes/memoryMergeLine.js";
import { DEFAULT_COMMAND_RATE_LIMITS } from "../../../src/authz/rateLimit.js";
import { NO_ROLE_SOURCES } from "../../../src/authz/roles.js";
import { runJob } from "../../../src/core/jobRunner.js";
import type { JobRunnerDeps } from "../../../src/core/jobRunner.js";
import type { JobRunResult } from "../../../src/core/jobRunner.js";
import type { Job, JobKind, JsonObject, NewJob } from "../../../src/core/types.js";
import { threadKeyFor } from "../../../src/forge/types.js";
import type { Actor, PrRef, PullRequest } from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import { createConsentReader } from "../../../src/pipeline/consent/index.js";
import { DEFAULT_COMMAND_TAG_SET } from "../../../src/pipeline/handlers/deps.js";
import type {
  HandlerDeps,
  LoopQuestion,
  LoopVerdict,
} from "../../../src/pipeline/handlers/deps.js";
import type { RepoSettings, StagePolicy } from "../../../src/pipeline/handlers/deps.js";
import type { GateFactSources } from "../../../src/pipeline/handlers/gateFacts.js";
import { unreadable } from "../../../src/pipeline/types.js";
import { registerHandlers } from "../../../src/pipeline/handlers/registry.js";
import type { HandlerFactory } from "../../../src/pipeline/handlers/registry.js";
import { activeStops } from "../../../src/pipeline/handlers/stops.js";
import { MemoryAuditStore, MemoryCommandSpendStore } from "../../fakes/authzStores.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryCommandConsentStore } from "../../fakes/commandConsentStore.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import type { FakeCodeHostOptions, SeedPr } from "../../fakes/fakeCodeHost.js";
import { MemoryEffectLedger, MemoryLimitGrantStore } from "../../fakes/handlerStores.js";
import { MemoryOptInStore, MemoryThreadStore, MemoryWaitStore } from "../../fakes/handlerStores.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryHoldStore } from "../../fakes/memoryHoldStore.js";
import { MemoryJobStore } from "../../fakes/memoryJobStore.js";
import { FakePermissionLookup } from "../../fakes/permissionLookup.js";
import { createAgentFakes } from "./agentFakes.js";
import type { AgentFakeOptions, AgentFakes } from "./agentFakes.js";
import { assertTold } from "./told.js";

/** The invented people of every handler test. Ids are what trust is decided on. */
export const ALICE: Actor = { login: "alice", id: "u-alice" };
/** A maintainer: may opt pull requests in and command the bot. */
export const MONA: Actor = { login: "mona", id: "u-mona" };
/** An outsider with no role. */
/** Fact sources of a harness without a gate: whatever is asked cannot be read. */
const UNREAD_FACTS: GateFactSources = {
  checks: (pr) => {
    const hostRules = { state: "unread", cause: unreadable() } as const;
    return Promise.resolve({ head: pr.headSha, verdict: "unreadable", hostRules });
  },
  scans: (pr) => {
    const scan = { head: pr.headSha, outcome: "unreadable" } as const;
    return Promise.resolve({ secrets: scan, vulnerabilities: scan });
  },
  runScans: () => Promise.reject(new Error("nothing to scan with")),
  budget: () => Promise.resolve({ stopped: false, statuses: [] }),
  body: () => Promise.reject(new Error("no body source")),
  baseBranches: () => [],
  trustedIds: () => [],
  bots: () => ({ ids: [], logins: [] }),
  killSwitch: () => Promise.resolve(true),
};

export const BOB: Actor = { login: "bob", id: "u-bob" };
/** The bot's own account. */
export const BOT: Actor = { login: "hail-bot[bot]", id: "u-bot", isBot: true };
export const BOT_ID = "u-bot";
const MONA_ID = "u-mona";
/** A maintainer whose id has the form a host gives: a prompt for an issue takes no other. */
export const MAINTAINER_ID = "7001";

/** What one job did, as the store recorded it. */
export interface RunReport {
  readonly result: JobRunResult;
  /** The job row after the run, with its stored outcome. */
  readonly job: Job;
  /** Jobs queued when the run ended (the follow-ups, and anything a wait handed over). */
  readonly queued: readonly Job[];
}

/** Options for {@link createHarness}. */
export interface HarnessOptions {
  readonly host?: FakeCodeHostOptions;
  readonly settings?: Partial<RepoSettings>;
  readonly stages?: StagePolicy;
  /** Shapes the agent-step fakes: runners, failover, prompt budget. */
  readonly agent?: AgentFakeOptions;
  /** Replaces members of the bundle (an ownership seam that denies, a governor that stops). */
  readonly overrides?: Partial<HandlerDeps>;
  /** Replaces the handler of individual kinds. */
  readonly factories?: Readonly<Partial<Record<JobKind, HandlerFactory>>>;
}

/** The fakes behind a {@link HandlerDeps} bundle, for seeding and assertions. */
export interface Harness {
  readonly deps: HandlerDeps;
  /** The raw fake, for seeding and assertions. Handlers get it wrapped by the write guard. */
  readonly host: FakeCodeHost;
  /** What the write guard does with writes: `live` (default), `shadow` or `off`. */
  mode: WriteMode;
  /** The ownership epoch `deps.mayAct` reports; raise it to model a takeover by another instance. */
  epoch: number;
  readonly clock: FakeClock;
  readonly log: MemoryLogger;
  readonly store: MemoryJobStore;
  readonly effects: MemoryEffectLedger;
  readonly waits: MemoryWaitStore;
  readonly mergeLine: MemoryMergeLine;
  readonly threads: MemoryThreadStore;
  readonly holds: MemoryHoldStore;
  readonly optIns: MemoryOptInStore;
  readonly limitGrants: MemoryLimitGrantStore;
  readonly shadowDecisions: MemoryShadowDecisions;
  /** What Hail remembers of its builds. A test may put another store here. */
  builds: HandlerDeps["builds"];
  readonly audit: MemoryAuditStore;
  readonly commandConsent: MemoryCommandConsentStore;
  readonly permissions: FakePermissionLookup;
  /** The fakes behind `deps.agentStep`: scripted agents, verdict log, budget, checkouts. */
  readonly agent: AgentFakes;
  /** Counter increments recorded through `deps.metrics`, as `name{label=value,…}`. */
  readonly metrics: string[];
  /** What `deps.loopGovernor` answers; replace to stop or park the loop. */
  governor: (state: LoopQuestion) => LoopVerdict | Promise<LoopVerdict>;
  /** What `deps.stages` answers. */
  stages: StagePolicy;
  /** The settings `deps.settingsFor` returns; null makes the repository unconfigured. */
  settings: RepoSettings | null;
  threadKey(pr: PrRef): string;
  /** Adds an open pull request by alice that mona opted in with the consent label. */
  addOptedInPr(seed?: SeedPr): PullRequest;
  /** A job for a pull request, keyed as ingest would key it. */
  jobFor(kind: JobKind, pr: PrRef, payload?: JsonObject, discriminator?: string): NewJob;
  /** Enqueues the job, claims it and runs it through the real job runner with the registered handlers. */
  run(job: NewJob, extra?: Partial<JobRunnerDeps>): Promise<RunReport>;
}

/**
 * Builds a handler dependency bundle from the in-memory fakes and a way to
 * run one job end to end: enqueue, claim, the real `runJob`, the stored
 * outcome. No database, no process, no network.
 */
export function createHarness(options: HarnessOptions = {}): Harness {
  const clock = new FakeClock();
  const now = (): Date => clock.now();
  const log = new MemoryLogger();
  const host = new FakeCodeHost({ now, botId: BOT_ID, ...options.host });
  const store = new MemoryJobStore(clock, {}, () => harness.effects);
  const commandConsent = new MemoryCommandConsentStore();
  const permissions = new FakePermissionLookup();
  const metrics: string[] = [];
  const agent = createAgentFakes(now, options.agent);
  const threadKey = (pr: PrRef): string => threadKeyFor(pr, host.forgeId);
  const consentContext = {
    isTrustedAuthor: (actor: { readonly id: string }) =>
      actor.id === ALICE.id || actor.id === MONA.id,
    selfAccountIds: [BOT_ID],
    mayOptIn: (actor: { readonly id: string }) => actor.id === MONA.id,
  };
  const guarded = guardWrites(host, () => harness.mode, { log, clock });
  const mergeLine = new MemoryMergeLine(clock);
  const harness: Harness = {
    host,
    mode: "live",
    epoch: 1,
    clock,
    log,
    store,
    effects: new MemoryEffectLedger(now),
    waits: new MemoryWaitStore((job) => store.enqueue(job), now),
    mergeLine,
    threads: new MemoryThreadStore(now),
    holds: new MemoryHoldStore(now),
    optIns: new MemoryOptInStore(),
    limitGrants: new MemoryLimitGrantStore(),
    shadowDecisions: new MemoryShadowDecisions(),
    builds: new MemoryBuildItemStore(),
    audit: new MemoryAuditStore(now),
    commandConsent,
    permissions,
    agent,
    metrics,
    governor: () => ({ action: "continue" }),
    stages: options.stages ?? { internal: "required", external: "off" },
    settings: {
      consent: { mode: "label", label: "bot" },
      consentContext,
      authz: {
        sources: {
          ...NO_ROLE_SOURCES,
          users: { contributor: [], maintainer: [MONA_ID, MAINTAINER_ID], operator: [] },
          botIds: [BOT_ID],
        },
        matrix: DEFAULT_PERMISSION_MATRIX,
        edited: "ignore",
      },
      externalReviewerIds: [],
      fixOnChangeRequest: false,
      rateLimits: DEFAULT_COMMAND_RATE_LIMITS,
      denialNotice: "once",
      tags: DEFAULT_COMMAND_TAG_SET,
      lostBaseChanges: "block",
      lostBaseSecondPerson: false,
      holdMarkers: ["bot:hold-merge"],
      holdEndsWithLine: true,
      requestsFrom: "writers",
      markerNamespace: "hail",
      mentions: { people: [], teams: [] },
      reconcile: { settleMs: 2 * 60_000, lookbackMs: 24 * 60 * 60_000 },
      namedBranches: { baseBranches: [], protectedBranches: [] },
      ...options.settings,
    },
    threadKey,
    addOptedInPr: (seed = {}) => {
      const pr = host.addPr({ author: ALICE, ...seed });
      host.editPr(pr.ref, { labels: [...pr.labels, "bot"] }, MONA);
      return host.peekPr(pr.ref);
    },
    jobFor: (kind, pr, payload = {}, discriminator) => {
      const key = threadKey(pr);
      const suffix = discriminator === undefined ? "" : `:${discriminator}`;
      return {
        kind,
        threadKey: key,
        dedupeKey: `${key}:${kind}${suffix}`,
        payload: { forgeId: pr.repo.forgeId, repo: pr.repo.slug, pr: pr.number, ...payload },
      };
    },
    run: async (job, extra = {}) => {
      const { jobId } = await store.enqueue(job);
      const claimed = await store.claim({ workerId: "host-a:1:g1", includeKinds: [job.kind] });
      if (claimed?.job.id !== jobId) throw new Error("the harness could not claim the job");
      const before = new Set((await store.list({ states: ["queued"] })).map(({ id }) => id));
      const registry = registerHandlers(harness.deps, options.factories);
      const result = await runJob({ store, registry, clock, log, ...extra }, claimed);
      const stored = await store.get(jobId);
      if (stored === null) throw new Error("the job vanished from the store");
      const queued = await store.list({ states: ["queued"] });
      // An event goes to the router, which passes on the governor's verdict and builds no notice.
      if (job.kind.startsWith("run.") && job.kind !== "run.notice") {
        const added = queued.filter(({ id, kind }) => kind === "run.notice" && !before.has(id));
        for (const { payload } of added) assertTold(payload);
      }
      return { result, job: stored, queued };
    },
    deps: {
      forges: {
        defaultForgeId: host.forgeId,
        get: (forgeId) => {
          if (forgeId !== host.forgeId) throw new Error(`forge ${forgeId} is not configured`);
          return guarded;
        },
        ids: () => [host.forgeId],
      },
      jobs: store,
      get threads() {
        return harness.threads;
      },
      get effects() {
        return harness.effects;
      },
      get waits() {
        return harness.waits;
      },
      get holds() {
        return harness.holds;
      },
      get optIns() {
        return harness.optIns;
      },
      get limitGrants() {
        return harness.limitGrants;
      },
      get shadowDecisions() {
        return harness.shadowDecisions;
      },
      get builds() {
        return harness.builds;
      },
      get audit() {
        return harness.audit;
      },
      commandSpend: new MemoryCommandSpendStore(),
      commandConsent,
      permissions: () => permissions,
      readConsent: (pr) => {
        const policy = harness.settings?.consent ?? { mode: "label", label: "" };
        return createConsentReader({
          ...consentContext,
          ...(harness.settings?.optInByRole === undefined
            ? {}
            : { optInByRole: harness.settings.optInByRole }),
          policy,
          getPr: (ref) => host.prs.get(ref),
          threadKeyOf: threadKey,
          commandStore: commandConsent,
          stopsOf: (ref) => activeStops(harness, threadKey(ref)),
          ...(host.editHistory?.labelAppliedBy === undefined
            ? {}
            : {
                labelAppliedBy: (target, label) =>
                  host.need("editHistory").labelAppliedBy?.(target, label) ?? Promise.resolve(null),
              }),
        })(pr);
      },
      mayAct: () => Promise.resolve({ allowed: true, epoch: harness.epoch }),
      modeHolds: () => Promise.resolve(true),
      settingsFor: () => harness.settings,
      stages: () => harness.stages,
      loopGovernor: (state) => Promise.resolve(harness.governor(state)),
      self: () => ({ accountIds: [BOT_ID] }),
      clock,
      log,
      agentStep: agent.ports,
      // No chain and no gate: `createStageHarness` supplies both.
      mergeStep: {
        ...{ externalReview: () => null, gateFor: () => null, facts: UNREAD_FACTS },
        mergeLine,
      },
      metrics: {
        inc: (name, labels = {}) => {
          const pairs = Object.entries(labels).map(([key, value]) => `${key}=${value}`);
          metrics.push(`${name}{${pairs.join(",")}}`);
        },
      },
      ...options.overrides,
    },
  };
  return harness;
}
