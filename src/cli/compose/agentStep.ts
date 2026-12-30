import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type { ConfigEnv, ConfigFiles } from "../../config/load.js";
import { configFor, routeRepo } from "../../config/resolve.js";
import type { HailConfig, RepoConfig } from "../../config/types.js";
import { createArtifactStore, DEFAULT_MAX_PATCH_BYTES } from "../../core/artifacts.js";
import { createBreakerStore } from "../../core/breakerStore.js";
import type { Db, SqlParam } from "../../core/db.js";
import { fullerDisk } from "../../core/diskGate.js";
import { PgPlanAnswers } from "../../core/planAnswers.js";
import { PgBuildResultStore } from "../../core/buildResultsPg.js";
import { countLeftCheckouts } from "../../core/leftCheckouts.js";
import { systemMemoryProbe } from "../../core/memoryProbe.js";
import type { WriteFence } from "../../core/ownershipFence.js";
import type { Clock, Logger, TwoPhaseResourceTracker, VerdictRecord } from "../../core/types.js";
import { createUsageLedger, exclusiveLedger } from "../../core/usageStore.js";
import type { BodyHistory, BodyRevision, CodeHost } from "../../forge/types.js";
import type { ForgeRegistry, PullRequest, RepoRef } from "../../forge/types.js";
import { prRefFromThreadKey, threadKeyFor } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { createBudgetLedger } from "../../pipeline/budgetLedger.js";
import type { HailBudgetLedger } from "../../pipeline/budgetLedger.js";
import type { RunnerAvailability } from "../../pipeline/exhaustion.js";
import type { FixSettings } from "../../pipeline/handlers/fixPorts.js";
import type { AgentStepPorts, TrustedInstructions } from "../../pipeline/handlers/ports.js";
import { PROMPT_FILES } from "../../pipeline/prompts.js";
import { createPgBuildItemStore } from "../../core/buildItemsPg.js";
import { leaveSlot } from "../../core/buildSlot.js";
import { planAnswerStore } from "../../pipeline/stores/planAnswers.js";
import { buildAnswerStore } from "../../pipeline/stores/buildAnswers.js";
import { pathMatcher } from "../../workspace/glob.js";
import { scanPushFor } from "./scans.js";
import type { StateStores } from "../../pipeline/stores/index.js";
import { isSelf } from "../../pipeline/trust.js";
import type { StoredBodyState } from "../../pipeline/trust.js";
import { pauseFor, readBreakers } from "../../runners/breakers.js";
import { createAgentExecutor } from "../../runners/process/executor.js";
import type { HostRunRequest } from "../../runners/process/executorTypes.js";
import { createNodeProcessHost } from "../../runners/process/nodeProcessHost.js";
import { homeFromPasswd } from "../../runners/process/runAs.js";
import { callRunAs } from "../../runners/process/runAsCall.js";
import { createProcessControl } from "../../runners/process/processControl.js";
import { nodeScratchFs } from "../../runners/process/scratchFs.js";
import { createTreeKiller } from "../../runners/process/tree.js";
import { assignmentForLabels, wantedLabels } from "../../runners/choice.js";
import { satisfiesEnforcement } from "../../runners/types.js";
import type { RoleAssignment } from "../../runners/types.js";
import type { SecretValueRegistry } from "../../secrets/index.js";
import { NodeExec } from "../../workspace/exec.js";
import { GitRunner } from "../../workspace/git.js";
import { resolveWorkRoot } from "../../workspace/paths.js";
import type { CommitIdentity } from "../../workspace/types.js";
import { assertAgentReading, createReadingLook } from "./agentReading.js";
import { toTrustPolicy } from "./access.js";
import {
  smallestRunOf,
  toAgentRepoSettings,
  toFixSettings,
  toBuildSettings,
  toPlanSettings,
  toRoleAssignment,
  toRoleSettings,
  toResolverSettings,
} from "./agentSettings.js";
import type { BudgetedRole } from "./agentSettings.js";
import { trustOfBody } from "./bodyTrust.js";
import { composeCheckouts } from "./checkouts.js";
import { claimSettingsFor } from "./claimTests.js";
import { externalAgentsOf } from "./externalAgents.js";
import { createTrustedLabels } from "./trustedLabels.js";
import { fixChecksFor } from "./fixChecks.js";
import type { MeasuringInput } from "./governor.js";
import { createOnExhaustion } from "./exhaustion.js";
import type { OnExhaustionOptions } from "./exhaustion.js";
import { bytes } from "./host.js";
import { toBudgetRules, toExhaustionConfig, toSyncSettings } from "./loop.js";
import { toLockfileRules, toLoopLimits } from "./limits.js";
import { lockfilePrograms } from "./lockfileRebuild.js";
import { toPushPolicy } from "./pushPolicy.js";
import { readRepoInstructions } from "./repoInstructions.js";
import { failingChecksAt } from "./requiredChecks.js";
import { runLogPath } from "./runLogs.js";
import { agentKeyValues, composeRunners } from "./runners.js";
import { versionProbe } from "./versionProbe.js";

const HOUR_MS = 3_600_000;

/** Thrown when a handler reaches a port this build does not compose. */
export class AgentPortUnavailableError extends Error {
  constructor(port: string) {
    super(`this build does not compose ${port}`);
    this.name = "AgentPortUnavailableError";
  }
}

type SharedCache = NonNullable<MeasuringInput["shared"]>;

/** What the composition root hands to {@link composeAgentStep}. Everything here exists already. */
export interface AgentStepInput {
  readonly config: HailConfig;
  /** Relative adapter files resolve against this directory. */
  readonly configDir: string;
  readonly files: ConfigFiles;
  /** The guarded hosts, the same objects the handlers get. */
  readonly forges: ForgeRegistry;
  readonly db: Db;
  /** From `createStateStores`. */
  readonly stores: Pick<StateStores, "verdicts" | "steps" | "runs" | "shadowCommits" | "conflicts">;
  /** Checked in the transaction of every budget reservation: a stale owner starts no paid run. */
  readonly fence: WriteFence;
  readonly tracker: TwoPhaseResourceTracker;
  readonly clock: Clock;
  readonly log: Logger;
  readonly metrics: OnExhaustionOptions["metrics"];
  readonly hostname: string;
  /** The platform the agents and the commands that check a fix claim run on. */
  readonly platform: NodeJS.Platform;
  /** The host's environment. An agent sees only the names its own policy allows. */
  readonly env: ConfigEnv;
  /** Registers a credential for redaction; see `composeSecrets`. */
  readonly protect: (value: string) => void;
  /** The registry `protect` writes to: finds known credentials in text an agent is about to get, and removes them from its log. */
  readonly registry: Pick<SecretValueRegistry, "spans" | "scrub">;
  /** Where agents work. Must exist. */
  readonly workRoot: string;
  /** Where only the host writes; outside `workRoot`. Must exist. */
  readonly hostRoot: string;
  /** The object cache measuring uses too, with the lock other workers honour. Absent: every checkout is fetched from the remote. */
  readonly shared?: SharedCache;
  /** Reads a bundled prompt template by file name. Default: the package's `prompts/` directory. */
  readonly readPrompt?: (file: string) => Promise<string>;
  /**
   * The configuration as the file says now. The look before each agent run
   * reads it, so a change to `accept_agents_read_worker_files` is seen before
   * the next run. Absent: the configuration this step was built with.
   */
  readonly configNow?: () => HailConfig;
}

/** Reads from the `prompts/` directory shipped with this package, from source and from `dist/` alike. */
export function readBundledPrompt(file: string): Promise<string> {
  return readFile(new URL(`../../../prompts/${file}`, import.meta.url), "utf8");
}

/** The identity on commits made on this host: the default forge's bot, under a domain that can never exist. */
export function commitIdentity(config: HailConfig): CommitIdentity {
  const forge = config.forges[config.default_forge];
  const name = forge?.bot_login ?? "hail";
  return { name, email: [forge?.bot_id ?? "hail", "bot.invalid"].join("@") };
}

/** The last recorded trusted `Spec:` lines of a thread, as the body assessment to carry over. */
export function storedBodyOf(history: readonly VerdictRecord[]): StoredBodyState | null {
  const last = [...history].reverse().find((record) => record.specLines !== undefined);
  const specLines = last?.specLines ?? [];
  return last === undefined ? null : { trusted: specLines.length > 0, specLines, holds: [] };
}

/**
 * Reads what may instruct the agent for a pull request. The handlers ask once
 * per job, and that is the only place the body's editor is read.
 *
 * When Hail itself edited the body last, the lines recorded with the last
 * verdict stay in force and nothing new is taken from the text.
 */
export async function readInstructions(
  config: HailConfig,
  repo: RepoConfig,
  pull: PullRequest,
  from: {
    readonly host: Pick<CodeHost, "editHistory">;
    readonly history: (threadKey: string) => Promise<readonly VerdictRecord[]>;
    readonly defaultForgeId: string;
  },
): Promise<TrustedInstructions> {
  const { editor, revisions }: BodyHistory = (await from.host.editHistory?.bodyHistory?.(pull)) ?? {
    editor: pull.bodyLastEditor,
  };
  if (editor === undefined) return instructionsOf(config, repo, pull);
  const byHail = isSelf(editor ?? pull.author, toTrustPolicy(config, repo));
  const stored = byHail
    ? storedBodyOf(await from.history(threadKeyFor(pull.ref, from.defaultForgeId)))
    : null;
  return instructionsOf(config, repo, { ...pull, bodyLastEditor: editor }, stored, revisions);
}

/**
 * What may instruct the agent for a pull request. Pure.
 *
 * Invariant: `Spec:` lines come only from a body whose last editor may
 * instruct, and only those that such an account brought in. The forge reports
 * both in the same read as the body, so nobody's trust is lent to text
 * someone else wrote. A forge that does not say gives no lines.
 */
export function instructionsOf(
  config: HailConfig,
  repo: RepoConfig,
  pull: PullRequest,
  stored: StoredBodyState | null = null,
  revisions?: readonly BodyRevision[],
): TrustedInstructions {
  const { specLines, ignoredSpecLines } = trustOfBody(config, repo, pull, stored, revisions);
  return { specLines, ...(ignoredSpecLines === undefined ? {} : { ignoredSpecLines }) };
}

/** Every agent any label rule could select; used only to find role assignments. */
const allRunnersOf = (assignment: RoleAssignment): readonly string[] => [
  ...new Set([
    ...assignment.runners,
    ...assignment.failover,
    ...(assignment.when ?? []).flatMap((rule) => [
      ...(rule.agents ?? []),
      ...(rule.failover ?? []),
    ]),
  ]),
];

/** Agents the already-selected assignment may actually use. */
const runnersOf = (assignment: RoleAssignment): readonly string[] => [
  ...new Set([...assignment.runners, ...assignment.failover]),
];

/** The budget ledger. A reservation asks the ownership fence in its own transaction. */
function fencedBudget(input: AgentStepInput, ttlMs: number): HailBudgetLedger {
  const { config, db, clock, log, fence } = input;
  return createBudgetLedger({
    rules: toBudgetRules(config),
    ledger: createUsageLedger(db, config.default_forge),
    exclusive: exclusiveLedger(
      {
        // The ledger only ever passes text, numbers, dates and null, which is what the driver accepts.
        query: (text, values) => db.query(text, values as readonly SqlParam[]),
        transaction: (fn) => db.transaction(fn),
      },
      { fence, defaultForgeId: config.default_forge },
    ),
    now: () => clock.now(),
    reservationTtlMs: ttlMs,
    unpricedCostUsd: config.budgets.unpriced_reservation_usd,
    log,
  });
}

/**
 * Builds everything the agent-step handlers need from the validated
 * configuration and the root's IO.
 *
 * Invariants:
 * - It refuses to start rather than run weaker: an agent whose settings
 *   cannot be honoured, a prompt that cannot be read, a missing root and an
 *   unusable `git` all throw here, before any job is claimed.
 * - Agents get no code-host credential and no ambient environment: the
 *   executor builds each child's environment from an allowlist, and an agent
 *   configured with a forge's credential variable is refused.
 * - A run is given the time limits of the agent that runs it.
 * - The fix role, a branch update and a conflict resolution run in the
 *   repository's write mode, read at each call. Null fix settings mean only
 *   that the repository wants no fixer. In shadow mode a fix is stored and
 *   nothing is pushed; in live mode the host pushes it.
 * - A checkout of a commit that shadow mode stored and did not push is
 *   refused unless the repository is in shadow mode now. The live handlers
 *   do not ask for one (`stillUnpushed` is false), and a stored commit must
 *   not be published if a caller bypasses them.
 * - Every push goes through the repository's own push policy
 *   (`toPushPolicy`); a repository that is not configured has none and
 *   refuses.
 * - A fix claim counts as verified only through the claim runner, with the
 *   commands of `checks.claim_tests`. Without a matching one it is unproven.
 */
export async function composeAgentStep(input: AgentStepInput): Promise<AgentStepPorts> {
  const { config, forges, db, clock, log, stores, tracker, hostname, env } = input;
  const killer = createTreeKiller();
  const layout = await resolveWorkRoot(input.workRoot, input.hostRoot);
  const host = createNodeProcessHost({ killer, hostEnv: env, sweepCwdUnder: [layout.jobs] });
  const runners = await composeRunners(config, {
    files: input.files,
    configDir: input.configDir,
    platform: input.platform,
    processHost: host,
    probe: versionProbe(host, layout.hostRoot, env, input.platform),
  });
  agentKeyValues(config, env, runners.tokenEnv).forEach(input.protect);
  await assertAgentReading(
    { config, registry: runners.registry, platform: input.platform, forges },
    ({ path, message }) => {
      log.event("agents.reading.accepted", { path, message });
    },
  );
  const readPrompt = input.readPrompt ?? readBundledPrompt;
  const reviewer = await readPrompt(PROMPT_FILES.reviewer);
  const fixer = await readPrompt(PROMPT_FILES.fixer);
  const decider = await readPrompt(PROMPT_FILES.decider);
  const resolver = await readPrompt(PROMPT_FILES.resolver);
  const planner = await readPrompt(PROMPT_FILES.planner);
  const builder = await readPrompt(PROMPT_FILES.builder);
  const identity = commitIdentity(config);
  const git = new GitRunner({ exec: new NodeExec(), hostEnv: env });
  const gitVersion = await git.text(["--version"], { cwd: layout.hostRoot });
  const breakers = createBreakerStore(db, () => clock.now());
  const longestRunMs = Math.max(
    0,
    ...runners.registry.ids().map((id) => runners.limitsOf(id).timeoutMs),
  );
  // A reservation outlives the longest run it can be for.
  const budget = fencedBudget(input, longestRunMs + HOUR_MS);

  const repoOf = (repo: RepoRef): RepoConfig | null => {
    const found = configFor(config, repo.slug);
    return found?.forge === repo.forgeId ? found : null;
  };
  const trustedLabels = createTrustedLabels(config, forges);
  const trustedLabelsForCandidates = async (
    threadKey: string,
    role: string,
    assignment: RoleAssignment,
  ): Promise<readonly string[] | null> => {
    const wanted = wantedLabels(assignment);
    return wanted.length === 0 ? [] : trustedLabels(threadKey, role, wanted);
  };
  const settingsFor: AgentStepPorts["settingsFor"] = (repo) => {
    const found = repoOf(repo);
    return found === null ? null : toAgentRepoSettings(config, found, reviewer);
  };
  // The guard's own answer: a worker that started live may have been taken down to shadow.
  const refuseUnpushed = (repo: RepoRef): void => {
    if (writeModeOf(forges.get(repo.forgeId), repo) !== "shadow") {
      throw new AgentPortUnavailableError(
        "a checkout of a commit that shadow mode stored and did not push",
      );
    }
  };
  const fixSettingsOf = (repo: RepoConfig): FixSettings | null =>
    toFixSettings(config, repo, fixer, decider, {
      failingChecks: (pull) => failingChecksAt(forges.get(repo.forge), repo, pull),
      registry: input.registry,
    });
  const fixSettingsFor: AgentStepPorts["fixSettingsFor"] = (repo) => {
    const found = repoOf(repo);
    return found === null ? null : fixSettingsOf(found);
  };
  const resolverOf = (repo: RepoConfig) => toResolverSettings(config, repo, resolver);
  // Settings that cannot be honoured stop the worker here, not the first fix job.
  const budgetedRoles = Object.entries(config.repos).flatMap(([slug, repo]): BudgetedRole[] => {
    const fix = fixSettingsOf(repo)?.fix ?? null;
    if (routeRepo(config, slug) === "drop") return [];
    const { review } = toAgentRepoSettings(config, repo, reviewer);
    return [
      review,
      fix,
      resolverOf(repo)?.role ?? null,
      toPlanSettings(config, repo, planner),
      ...externalAgentsOf(config, repo, reviewer),
    ].flatMap((settings) => (settings === null ? [] : [{ repo: slug, settings }]));
  });
  /** Several external reviewers share one role, so what counts are those that may use the agent. */
  const assignmentsOf = (repo: RepoRef, role: string, runner: string): RoleAssignment[] => {
    const found = repoOf(repo);
    if (found === null) return [];
    return [
      toAgentRepoSettings(config, found, reviewer).review,
      fixSettingsOf(found)?.fix ?? null,
      resolverOf(found)?.role ?? null,
      toPlanSettings(config, found, planner),
      ...externalAgentsOf(config, found, reviewer),
    ]
      .flatMap((settings) => settings?.assignment ?? [])
      .filter((one) => one.role === role && allRunnersOf(one).includes(runner));
  };

  const candidates = async (subject: {
    readonly threadKey: string;
    readonly repository?: RepoRef;
    readonly role: string;
    readonly runner: string;
    readonly assignment?: RoleAssignment;
  }): Promise<readonly RunnerAvailability[]> => {
    const at =
      subject.repository ??
      prRefFromThreadKey(subject.threadKey, forges.defaultForgeId)?.repo ??
      null;
    const configured =
      subject.assignment === undefined
        ? at === null
          ? []
          : assignmentsOf(at, subject.role, subject.runner)
        : [subject.assignment];
    if (at === null || configured.length === 0) return [];
    const assignments: readonly RoleAssignment[] =
      subject.assignment === undefined
        ? await Promise.all(
            configured.map(async (one) =>
              assignmentForLabels(
                one,
                await trustedLabelsForCandidates(subject.threadKey, subject.role, one),
              ),
            ),
          )
        : configured;
    const active = assignments;
    if (active.length === 0) return [];
    const { threadKey } = subject;
    const repo = at.slug;
    const open = await readBreakers(breakers, { threadKey, repo }, clock.now());
    return Promise.all(
      [...new Set(active.flatMap(runnersOf))].map(async (id) => {
        const profiles = runners.registry.get(id)?.profiles;
        const lines = await budget.status({ threadKey, repo, runner: id });
        return {
          id,
          paused: pauseFor(open, id) !== undefined,
          meetsMinEnforcement: active.some((one) => {
            const offered = profiles?.[one.profile];
            return (
              runnersOf(one).includes(id) &&
              offered !== undefined &&
              satisfiesEnforcement(offered, one.minEnforcement ?? "prompt-only")
            );
          }),
          hasBudget: lines.every((line) => line.level !== "exhausted"),
          // The configuration has no model floor: naming an agent for a role accepts its model.
          meetsModelFloor: true,
        };
      }),
    );
  };

  const runAsUser = config.workspace.run_as?.user;
  let signInHome: string | undefined;
  if (runAsUser !== undefined && input.platform === "linux") {
    const passwd = await readFile("/etc/passwd", "utf8").catch(() => "");
    signInHome = homeFromPasswd(passwd, runAsUser) ?? undefined;
  }
  const runAs =
    runAsUser === undefined
      ? undefined
      : { user: runAsUser, ...(signInHome === undefined ? {} : { home: signInHome }) };
  const executor = createAgentExecutor({
    ...{ host, ledger: tracker, runs: stores.runs, hostName: hostname, clock, log },
    ...{ hostEnv: env, fs: nodeScratchFs, gitVersion, agentGitIdentity: identity },
    hostScratchRoot: layout.hostRuns,
    transcriptRoot: layout.transcripts,
    scrub: (text) => input.registry.scrub(text),
    transcriptMaxBytes: bytes(config.cleanup.transcripts.max_file_size),
    freeSpace: async () => ({
      disk: (await fullerDisk([input.workRoot, input.hostRoot]))?.freeBytes ?? null,
      memory: systemMemoryProbe().sample().availableBytes,
    }),
    inspectProcess: (pid) => createProcessControl({ killer }).inspect(pid),
    ...(runAs === undefined ? {} : { runAs }),
  });
  /** How the operator's commands are run, for the checks and for claims. */
  const commands = {
    ...{ processHost: host, tracker, platform: input.platform },
    inspect: (pid: number) => createProcessControl({ killer }).inspect(pid),
    ...(runAs === undefined ? {} : { runAs: { user: runAs.user } }),
  };
  // Found once, before any pull request is checked out, and never inside a checkout.
  const programs = new Map<string, string>();
  const untrusted = [input.workRoot, input.hostRoot];
  const search = { env, platform: input.platform, untrusted };
  for (const [name, file] of lockfilePrograms(config, search)) {
    if (file === null) log.event("lockfile.program-missing", { program: name });
    else programs.set(name, file);
  }
  const composed = await composeCheckouts({
    ...{ workRoot: input.workRoot, hostRoot: input.hostRoot },
    ...{ forges, tracker, clock, log, hostname, hostEnv: env, identity },
    artifacts: createArtifactStore(db, { fence: input.fence }),
    shadowCommits: stores.shadowCommits,
    buildResults: new PgBuildResultStore(db, { fence: input.fence }),
    maxPatchBytes: DEFAULT_MAX_PATCH_BYTES,
    ...(input.shared === undefined
      ? {}
      : { shared: { ...input.shared, policy: { mode: "ephemeral" as const } } }),
    pushPolicyFor: (repo) => {
      const found = repoOf(repo);
      if (found === null) throw new AgentPortUnavailableError("a push policy for this repository");
      return toPushPolicy(found);
    },
    lockfilesFor: (repo) => {
      const found = repoOf(repo);
      if (found === null) throw new AgentPortUnavailableError("lockfiles for this repository");
      return toLockfileRules(found, programs);
    },
    sizeExclusionsFor: (repo) => {
      const found = repoOf(repo);
      if (found === null) throw new AgentPortUnavailableError("size limits for this repository");
      return toLoopLimits(found).size;
    },
    scanBuildPush: (repo, diff) => {
      const found = repoOf(repo);
      if (found === null) throw new AgentPortUnavailableError("a secret scan for this repository");
      return scanPushFor(found.security)(diff);
    },
    ...(runAs === undefined ? {} : { shareAgentTree: true }),
    ...(runAs === undefined
      ? {}
      : {
          openAgentTree: async (directory: string) => {
            const result = await callRunAs({
              user: runAs.user,
              frame: { op: "open", directories: [directory] },
              timeoutMs: 180_000,
            });
            if (result.code !== 0)
              throw new Error("the agent-owned workspace could not be opened for cleanup");
          },
        }),
    claimTests: { ...commands, settingsFor: (repo) => claimSettingsFor(config, repo) },
    fixChecks: { ...commands, settingsFor: (repo) => fixChecksFor(config, repo) },
  });
  return {
    settingsFor,
    fixSettingsFor,
    trustedLabels,
    instructionsFor: async (pull) => {
      const repo = repoOf(pull.ref.repo);
      if (repo === null) return { specLines: [] };
      const from = forges.get(pull.ref.repo.forgeId);
      const given = await readInstructions(config, repo, pull, {
        host: from,
        history: (threadKey) => stores.verdicts.history(threadKey),
        defaultForgeId: forges.defaultForgeId,
      });
      return { ...given, ...(await readRepoInstructions(repo, pull, from)) };
    },
    steps: stores.steps,
    verdicts: stores.verdicts,
    runs: stores.runs,
    budget,
    breakers,
    runners: runners.registry,
    runnerAuth: (id) => runners.authOf(id),
    accountOf: (id) => runners.accountOf(id),
    readingLook: createReadingLook({
      ...{ config, registry: runners.registry, platform: input.platform, forges },
      ...(input.configNow === undefined ? {} : { configNow: input.configNow }),
    }),
    leftCheckouts: (threadKey) => countLeftCheckouts(db, { host: hostname, threadKey }),
    onExhaustion: createOnExhaustion({
      ...{ breakers, clock, log, candidates, metrics: input.metrics },
      policy: toExhaustionConfig(config),
      smallestRun: (limit) =>
        smallestRunOf(budgetedRoles, limit, config.budgets.unpriced_reservation_usd),
    }),
    agents: {
      run: (runner, request) => {
        const run: HostRunRequest = {
          ...request,
          ...runners.limitsOf(runner.id),
          // Everything of this job's workspace is the agent's to write, not only the checkout.
          agentWritableDirs: [path.dirname(request.cwd)],
        };
        return executor.run(runner, run);
      },
    },
    checkouts: composed.checkouts,
    planning: {
      settingsFor: (repo) => {
        const found = repoOf(repo);
        return found === null ? null : toPlanSettings(config, found, planner);
      },
      checkouts: composed.baseCheckouts,
      answers: planAnswerStore(new PgPlanAnswers(db)),
      buildFor: (repo) => {
        const found = repoOf(repo);
        return found === null ? null : toBuildSettings(found);
      },
      items: createPgBuildItemStore(db),
      leaveSlot: (input) => leaveSlot(db, input),
    },
    ...(Object.values(config.repos).some(
      (repo) => repo.build.enabled && repo.roles.build !== undefined,
    )
      ? {
          building: {
            settingsFor: (repo) => {
              const found = repoOf(repo);
              const role = found?.roles.build;
              if (
                found === null ||
                found === undefined ||
                !found.build.enabled ||
                role === undefined
              )
                return null;
              return toRoleSettings(
                config,
                toRoleAssignment("build", "workspace-write", role),
                builder,
                bytes(found.review.max_diff_size),
                found.instructions,
              );
            },
            checkouts: composed.buildCheckouts,
            answers: (of, runId) => buildAnswerStore(new PgPlanAnswers(db), of, runId),
            corrections: (repo) => repoOf(repo)?.build.corrections ?? 0,
            maxChangedLines: (repo) => {
              const found = repoOf(repo);
              return found?.limits.pr.max_changed_lines.max ?? 0;
            },
            maxReplans: (repo) => repoOf(repo)?.build.max_replans ?? 0,
            titleTemplate: (repo) => repoOf(repo)?.build.pr_title ?? "{title} (#{issue})",
            isTestFile: (repo, file) => pathMatcher(repoOf(repo)?.fix.test_paths ?? [])(file),
            scanPush: (repo, diff) => {
              const found = repoOf(repo);
              if (found === null || found === undefined)
                throw new Error("a build belongs to a configured repository");
              return scanPushFor(found.security)(diff);
            },
          },
        }
      : {}),
    unpushedCheckouts: {
      acquire: async (request) => {
        refuseUnpushed(request.pull.ref.repo);
        return composed.unpushedCheckouts.acquire(request);
      },
      acquireFix: async (request) => {
        refuseUnpushed(request.pull.ref.repo);
        return composed.unpushedCheckouts.acquireFix(request);
      },
    },
    fixCheckouts: composed.fixCheckouts,
    sync: {
      settingsFor: (repo) => {
        const found = repoOf(repo);
        return found === null ? null : toSyncSettings(found);
      },
      acquire: (request) => composed.syncCheckouts.acquire(request),
    },
    conflicts: {
      resolverFor: (repo) => {
        const found = repoOf(repo);
        return found === null ? null : resolverOf(found);
      },
      tries: stores.conflicts,
      acquire: (request) => composed.syncCheckouts.acquire(request),
    },
    hostName: hostname,
    transcriptFor: (run) => runLogPath(layout.transcripts, run, clock.now(), randomUUID()),
    newNonce: () => randomBytes(24).toString("base64url"),
  };
}
