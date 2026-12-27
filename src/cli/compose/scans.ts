import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ConfigEnv } from "../../config/load.js";
import { configFor } from "../../config/resolve.js";
import { personMerges } from "../../config/stages.js";
import type { HailConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import type { WriteFence } from "../../core/ownershipFence.js";
import { PgScanResultStore } from "../../core/scanResultsPg.js";
import type { ScanResultStore } from "../../core/scanResultsPg.js";
import type { ShadowCommit, ShadowCommitStore } from "../../core/shadowCommits.js";
import type { Clock, Logger, TwoPhaseResourceTracker } from "../../core/types.js";
import type { ForgeRegistry, PullRequest, RepoRef } from "../../forge/types.js";
import { createNodeProcessHost } from "../../runners/process/nodeProcessHost.js";
import { createProcessControl } from "../../runners/process/processControl.js";
import { gitSafetyFilesUnder } from "../../runners/process/gitSafety.js";
import { createTreeKiller } from "../../runners/process/tree.js";
import type { ProcessHost } from "../../runners/types.js";
import type { SecuritySettings } from "../../security/fromConfig.js";
import { securitySettingsFromConfig } from "../../security/fromConfig.js";
import { decidePush } from "../../security/gate.js";
import type { PushDecision } from "../../security/gate.js";
import { ROOT_MANIFEST } from "../../security/manifestChange.js";
import { matchesPath } from "../../security/pathMatch.js";
import {
  CI_DEFINITION_PATHS,
  DEPENDENCY_LOCKFILES,
  DEPENDENCY_MANIFESTS,
} from "../../security/riskyChanges.js";
import { scanDiff } from "../../security/scan.js";
import { createCommandVulnSource } from "../../security/vuln/commandSource.js";
import { isHostProgram } from "../../util/programPath.js";
import { BASE_MERGE_LIMITS, listBaseMerges, readBaseMerges } from "../../workspace/baseMerges.js";
import { MirrorCache } from "../../workspace/cache.js";
import { readCiFiles } from "../../workspace/ciFiles.js";
import type { Exec } from "../../workspace/exec.js";
import { NodeExec } from "../../workspace/exec.js";
import { GitRunner } from "../../workspace/git.js";
import { readHistory } from "../../workspace/history.js";
import { GitHost } from "../../workspace/hostGit.js";
import { KeyedLock } from "../../workspace/lock.js";
import { GitWorkspaceManager } from "../../workspace/manager.js";
import { resolveWorkRoot } from "../../workspace/paths.js";
import { sameScanInput } from "../../workspace/scanBase.js";
import { writeScanTree } from "../../workspace/scanTrees.js";
import type { CommitIdentity, PushPolicy, Workspace } from "../../workspace/types.js";
import { unbundleCommit } from "../../workspace/commitBundle.js";
import { findAuditProgram } from "./auditProgram.js";
import { createAuditRunner } from "./auditRunner.js";
import type { AuditProcessDeps } from "./auditRunner.js";
import { baseChangesDigest, hasNoMerge } from "./baseChanges.js";
import { scanHead } from "./headScans.js";
import type { HeadScanRequest, HeadScans, ScanCheckout } from "./headScans.js";
import { ComposeError } from "./runtime.js";
import { createUnpushedVulns } from "./unpushedVulns.js";
import type { UnpushedVulnSource } from "../../pipeline/handlers/shadowVulns.js";

/** The job a scan runs for: it owns the checkout and the processes, and its signal stops them. */
export interface ScanJob {
  readonly threadKey: string;
  readonly jobId: string;
  readonly signal: AbortSignal;
}

/** The scans of a pull request's head: what is stored, and the making of it. */
export interface ScanSource {
  /** The stored outcomes. Scans nothing and needs no workspace: a missing result is `pending`. */
  scans(pull: PullRequest): Promise<HeadScans>;
  /** Scans what has no stored result, and stores it. Rejects on a worker without a workspace. */
  runScans(pull: PullRequest, job: ScanJob): Promise<HeadScans>;
  /** The vulnerability check of a stored fix of shadow mode. */
  readonly unpushedVulns: UnpushedVulnSource;
}

/** What {@link composeScans} takes from the composition root. */
export interface ComposeScansInput {
  readonly config: HailConfig;
  readonly db: Db;
  readonly fence: WriteFence;
  /** The guarded hosts, the same objects the handlers get. */
  readonly forges: Pick<ForgeRegistry, "get">;
  readonly tracker: TwoPhaseResourceTracker;
  /** The immutable id of a repository, or null when it is not known. */
  readonly leaseKeyOf: (repo: RepoRef) => string | null;
  readonly clock: Clock;
  readonly log: Logger;
  readonly hostname: string;
  /** The host's environment. Git and the audit commands each get their own allowlist of it. */
  readonly env: ConfigEnv;
  /** The platform the audit commands run on. */
  readonly platform: NodeJS.Platform;
  /** The bot, for the git settings of a child process. No commit is made. */
  readonly identity: CommitIdentity;
  /** Where the commits of shadow mode are kept. */
  readonly shadowCommits: Pick<ShadowCommitStore, "read">;
  /** Where checkouts live. Without both roots nothing can be scanned. */
  readonly roots?: { readonly workRoot: string; readonly hostRoot: string };
  /** Tests only: other boundaries than the operating system's. */
  readonly boundaries?: {
    readonly store?: ScanResultStore;
    readonly exec?: Exec;
    readonly host?: ProcessHost;
  };
}

/** The patterns of the files that the host rebuilds: no side's lines are expected in them. */
const lockfilesOf = (config: HailConfig, repo: RepoRef): readonly string[] =>
  configFor(config, repo.slug)?.sync.lockfiles.map((lockfile) => lockfile.path) ?? [];

/**
 * Whether this repository compares merges of the base. Both `block` and
 * `report` do. A repository Hail does not merge (`off`, `manual`, `dry-run`)
 * does not: there is no gate for the answer to reach.
 */
export function wantsBaseChanges(config: HailConfig, repo: RepoRef): boolean {
  const found = configFor(config, repo.slug);
  if (found === undefined || found.forge !== repo.forgeId || found.mode === "off") return false;
  if (personMerges(found)) return false;
  const mode = found.merge.lost_base_changes;
  return mode === "block" || mode === "report";
}

const matchesAny = (patterns: readonly string[], file: string): boolean =>
  patterns.some((pattern) => matchesPath(pattern, file));

/** For a read, which nothing has to stop. */
const NEVER = new AbortController().signal;

/** Nothing is ever pushed from a scan's checkout. This policy would refuse all of it. */
const NOTHING_LEAVES: PushPolicy = {
  protectedPaths: ["**"],
  testPaths: [],
  harnessPaths: [],
  lockfiles: [],
  maxFiles: 0,
  maxFileBytes: 0,
  maxChangedLines: 0,
};

/** The security settings of every configured repository, by slug, checked at start. */
function settingsBySlug(
  config: HailConfig,
  platform: NodeJS.Platform,
): ReadonlyMap<string, SecuritySettings> {
  const found = new Map<string, SecuritySettings>();
  for (const [slug, repo] of Object.entries(config.repos)) {
    let settings: SecuritySettings;
    try {
      settings = securitySettingsFromConfig(repo.security);
    } catch (error) {
      // The message names a setting and never repeats a value.
      throw new ComposeError(`repos.${slug}: ${error instanceof Error ? error.message : "error"}`);
    }
    const relative = settings.commands.find(
      (spec) => !isHostProgram(spec.command[0] ?? "", platform),
    );
    if (relative !== undefined) {
      throw new ComposeError(
        `repos.${slug}.security.vulnerabilities.sources: the program of "${relative.id}" is a ` +
          "relative path, which would name a file of the pull request. Use a program name or an absolute path.",
      );
    }
    found.set(slug, settings);
  }
  return found;
}

/** With `stored`, the checkout is of that commit, which was built on the pull request's head. */
export type ScanCheckouts = (
  pull: PullRequest,
  job: ScanJob,
  settings: SecuritySettings,
  stored?: ShadowCommit,
) => NonNullable<HeadScanRequest["checkout"]>;

async function composeScanCheckouts(
  input: ComposeScansInput,
  roots: NonNullable<ComposeScansInput["roots"]>,
  commands: readonly string[],
): Promise<ScanCheckouts> {
  const { clock, log, tracker, forges, env, identity, hostname } = input;
  const git = new GitRunner({ exec: input.boundaries?.exec ?? new NodeExec(), hostEnv: env });
  const layout = await resolveWorkRoot(roots.workRoot, roots.hostRoot);
  const noLock = new KeyedLock(() =>
    Promise.reject(new Error("no cross-process lock is composed")),
  );
  const parts = { git, layout, lock: noLock, tracker, clock, log, host: hostname };
  const cache = new MirrorCache({ ...parts, policy: { enabled: false, maxAgeMs: 0, ttlMs: 0 } });
  // A checkout of its own for every scan: no agent has ever run in it.
  const workspaces = new GitWorkspaceManager({ ...parts, cache, policy: { mode: "ephemeral" } });
  const hostGit = new GitHost({ git, log, identity, lockfiles: [], pushPolicy: NOTHING_LEAVES });
  // Found once, before any pull request is checked out, and never inside a checkout.
  const programs = new Map<string, string>();
  for (const command of new Set(commands)) {
    const untrusted = [layout.root, layout.hostRoot];
    const file = findAuditProgram(command, { env, platform: input.platform, untrusted });
    if (file === null) log.event("scan.program-missing", { program: command });
    else programs.set(command, file);
  }
  const killer = createTreeKiller();
  const processes: AuditProcessDeps = {
    host:
      input.boundaries?.host ??
      createNodeProcessHost({ killer, hostEnv: env, sweepCwdUnder: [layout.jobs] }),
    ledger: tracker,
    hostName: hostname,
    inspect: (pid) => createProcessControl({ killer }).inspect(pid),
    log,
    now: () => clock.now().getTime(),
    hostEnv: env,
    platform: input.platform,
    programs,
  };

  const treesOf = async (
    workspace: Workspace,
    base: string,
    settings: SecuritySettings,
    signal: AbortSignal,
  ) => {
    const local = { cwd: workspace.hostDir, gitDir: workspace.gitDir, signal };
    // Compared with where the pull request began: a fix that landed on the base since is not its doing.
    const mergeBase = await git.text(["merge-base", base, workspace.headSha], local);
    const write = async (name: string, commit: string): Promise<string> => {
      const directory = path.join(workspace.tempDir, name);
      const kinds = {
        isDependencyFile: (file: string) =>
          matchesAny(DEPENDENCY_LOCKFILES, file) || matchesAny(DEPENDENCY_MANIFESTS, file),
        isConfigFile: (file: string) => matchesAny(settings.scannerConfigFiles, file),
      };
      const at = {
        git,
        gitDir: workspace.gitDir,
        hostTempDir: path.join(workspace.hostDir, "tmp"),
      };
      await writeScanTree({ ...at, directory, kinds, signal }, commit, base);
      return directory;
    };
    return {
      base: await write("scan-base", mergeBase),
      head: await write("scan-head", workspace.headSha),
      mergeBase,
    };
  };

  return (pull, job, settings, stored) => async (use) => {
    const { repo } = pull.ref;
    const { signal, threadKey } = job;
    const host = forges.get(repo.forgeId);
    const credentials = await host.identity.gitCredentials(repo);
    const remoteUrl = host.repo.cloneUrl(repo);
    const owner = { kind: "job", id: job.jobId } as const;
    const request = {
      ...{ repo, threadKey, owner, remoteUrl, signal },
      ...(credentials === null ? {} : { credentials }),
      branch: pull.headBranch,
      headSha: pull.headSha,
      headRef: pull.headIsFork ? host.repo.prHeadRefspec(pull.ref) : null,
    };
    return workspaces.withWorkspace(request, async (placed, leave) => {
      if (stored !== undefined) await unbundleCommit(git, placed, stored, signal);
      const workspace = { ...placed, headSha: stored?.headSha ?? placed.headSha };
      const auth = { url: remoteUrl, ...(credentials === null ? {} : { credentials }) };
      const base = await hostGit.fetchBranch(workspace, pull.baseBranch, auth, signal);
      const local = { cwd: workspace.hostDir, gitDir: workspace.gitDir, signal };
      const gitSafety = gitSafetyFilesUnder(path.join(workspace.hostDir, "tmp", "git"), identity);
      const scratchDir = path.join(workspace.tempDir, "scan");
      if (settings.commands.length > 0) {
        await mkdir(gitSafety.hooksDir, { recursive: true });
        await writeFile(gitSafety.globalConfig, "", "utf8");
        for (const dir of ["home", "tmp", "cache"]) {
          await mkdir(path.join(scratchDir, dir), { recursive: true });
        }
      }
      const runner = createAuditRunner(processes, {
        ...{ owner, scratchDir, gitSafety, signal, onLeft: leave },
      });
      const lockfiles = lockfilesOf(input.config, repo);
      const checkout: ScanCheckout = {
        base,
        // Without the commit messages: they are public already, and nobody can change one without a new history.
        history: () => readHistory(git, local, base, workspace.headSha, "diffs"),
        trees: () => treesOf(workspace, base, settings, signal),
        ciFiles: () => {
          const isDefinition = (file: string) => matchesAny(CI_DEFINITION_PATHS, file);
          const range = { base, head: workspace.headSha };
          return readCiFiles(git, local, range, isDefinition, ROOT_MANIFEST);
        },
        sameInputSince: (from) =>
          sameScanInput(git, local, { from, to: base, head: workspace.headSha }, (file) =>
            matchesAny(settings.scannerConfigFiles, file),
          ),
        baseMerges: async (known) => {
          const ignored = new Set<string>();
          const ignore = (file: string): boolean => {
            const left = matchesAny(lockfiles, file);
            if (left) ignored.add(file);
            return left;
          };
          const range = { head: workspace.headSha, baseTip: base };
          const deadline = AbortSignal.timeout(BASE_MERGE_LIMITS.ms);
          const seen = await readBaseMerges(git, local, { ...range, known, ignore, deadline });
          return { seen, ignored: [...ignored] };
        },
        sameMergesSince: async (from) => {
          const at = (baseTip: string) =>
            listBaseMerges(git, local, { head: workspace.headSha, baseTip });
          return JSON.stringify(await at(from)) === JSON.stringify(await at(base));
        },
        sources: settings.commands.map((spec) => createCommandVulnSource(spec, runner)),
      };
      return use(checkout);
    });
  };
}

/**
 * Builds the source of the merge gate's scan outcomes.
 *
 * Invariants:
 * - Rules, allow-lists and audit commands come from the operator's
 *   configuration, scanner files from the base branch. A pull request
 *   chooses none of them.
 * - A repository that is not configured is `unreadable`.
 * - A scan runs in a checkout of its own, which the ledger knows before it
 *   exists and which is gone when the answer is given. One in which a
 *   command could not be ended is left to the janitor.
 * - Reading never scans, so the gate stays a short job on any worker.
 *
 * @throws {ComposeError} at start, for a security section that cannot be honoured
 */
export async function composeScans(input: ComposeScansInput): Promise<ScanSource> {
  const { config, clock, log, forges } = input;
  const bySlug = settingsBySlug(config, input.platform);
  const store = input.boundaries?.store ?? new PgScanResultStore(input.db, { fence: input.fence });
  const commands = [...bySlug.values()].flatMap((settings) =>
    settings.commands.map((spec) => spec.command[0] ?? ""),
  );
  const checkouts =
    input.roots === undefined ? null : await composeScanCheckouts(input, input.roots, commands);
  const settingsOf = (repo: RepoRef): SecuritySettings | undefined => {
    const found = configFor(config, repo.slug);
    return found?.forge === repo.forgeId ? bySlug.get(found.slug) : undefined;
  };
  const answer = (pull: PullRequest, job: ScanJob | null): Promise<HeadScans> => {
    const { repo, number } = pull.ref;
    const settings = settingsOf(repo);
    if (settings === undefined) {
      const none = { head: pull.headSha, outcome: "unreadable" } as const;
      return Promise.resolve({ secrets: none, vulnerabilities: none });
    }
    return scanHead(
      { store, clock, log },
      {
        ...{ threadKey: job?.threadKey ?? "", signal: job?.signal ?? NEVER, settings },
        ...{ repoId: input.leaseKeyOf(repo), pr: number, head: pull.headSha },
        ...(wantsBaseChanges(config, repo)
          ? {
              baseChanges: {
                digest: baseChangesDigest(lockfilesOf(config, repo)),
                hasNoMerge: () => hasNoMerge(forges.get(repo.forgeId), pull),
              },
            }
          : {}),
        baseTip: () => forges.get(repo.forgeId).repo.branchHead(repo, pull.baseBranch),
        checkout: job === null || checkouts === null ? null : checkouts(pull, job, settings),
      },
    );
  };
  return {
    unpushedVulns: createUnpushedVulns({
      ...{ db: input.db, shadowCommits: input.shadowCommits, log, checkouts, settingsOf },
    }),
    scans: (pull) => answer(pull, null),
    runScans: (pull, job) =>
      checkouts === null
        ? Promise.reject(new Error("this worker has no workspace to scan in"))
        : answer(pull, job),
  };
}

/**
 * The check of what Hail is about to push, for the fix role
 * (`FixSettings.scanPush`): `text` is the pending work commit by commit, with
 * the commit objects. The names of new files are scanned too. The rules and
 * allowances are those of the operator's configuration.
 *
 * Invariant: it cannot be switched off; `scan_pull_requests` does not touch it.
 *
 * @throws {Error} for a security section that cannot be honoured, before anything is pushed
 */
export function scanPushFor(
  section: Parameters<typeof securitySettingsFromConfig>[0],
): (text: string) => PushDecision {
  const { secrets } = securitySettingsFromConfig(section);
  return (text) => decidePush(scanDiff(text, secrets, { fileNames: true }));
}
