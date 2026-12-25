import { randomUUID } from "node:crypto";

import type { ArtifactStore } from "../../core/artifacts.js";
import { MAX_SHADOW_BUNDLE_BYTES } from "../../core/shadowCommits.js";
import type { ShadowCommitStore } from "../../core/shadowCommits.js";
import type { Clock, Logger, ResourceTracker } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import type {
  CheckRun,
  FixCheckout,
  FixCheckoutPort,
  FixPushOutcome,
} from "../../pipeline/handlers/fixPorts.js";
import type {
  CheckoutPort,
  CheckoutRequest,
  UnpushedCheckout,
  UnpushedCheckoutPort,
  UnpushedCheckoutRequest,
} from "../../pipeline/handlers/ports.js";
import type { SyncCheckout, SyncStepPorts } from "../../pipeline/handlers/syncPorts.js";
import type { FixClaimObservation } from "../../pipeline/protocol/claims.js";
import { MirrorCache } from "../../workspace/cache.js";
import { captureWork } from "../../workspace/capture.js";
import { bundleCommit, BundleDamagedError, unbundleCommit } from "../../workspace/commitBundle.js";
import type { Exec } from "../../workspace/exec.js";
import { NodeExec } from "../../workspace/exec.js";
import { GitRunner } from "../../workspace/git.js";
import { GitHost } from "../../workspace/hostGit.js";
import type { AdvisoryLock } from "../../workspace/lock.js";
import { KeyedLock } from "../../workspace/lock.js";
import { GitWorkspaceManager } from "../../workspace/manager.js";
import { resolveWorkRoot } from "../../workspace/paths.js";
import { changeAgainst, placeCommit } from "../../workspace/unpushedCheckout.js";
import { HeadMovedError, PushOutcomeUnknownError } from "../../workspace/types.js";
import type {
  CachePolicy,
  CommitIdentity,
  HostGit,
  LockfileRegeneration,
  MergeOptions,
  PushOutcome,
  PushPolicy,
  PushRequest,
  RegenerateLockfile,
  Workspace,
  WorkspaceLease,
  WorkspaceManager,
  WorkspacePolicy,
} from "../../workspace/types.js";
import { findAuditProgram } from "./auditProgram.js";
import { createClaimTestRunner } from "./claimTests.js";
import type { ClaimTestOptions } from "./claimTests.js";
import { createFixChecks } from "./fixChecks.js";
import type { FixCheckOptions, RunFixChecks } from "./fixChecks.js";
import { createLockfileRebuild, withPrograms } from "./lockfiles.js";
import type { LockfileRebuildOptions, RebuildJob } from "./lockfiles.js";

/** The message of the commit the host makes from what an agent left in its tree. Fixed: no agent text in it. */
const LEFTOVERS_MESSAGE = "fix: address review findings";

/** One claim to check by running the test it names. The test exists at `sha`. */
export interface ClaimedTest {
  readonly workspace: Workspace;
  readonly sha: string;
  /** The tip of the base branch, read from the remote. */
  readonly base: string;
  /** The head the fix started from. */
  readonly startHead: string;
  /** The test's file, a checked repository path. */
  readonly test: string;
  /** The test's name. Untrusted text. */
  readonly testName: string;
  readonly jobId: string;
  readonly signal: AbortSignal;
  /** Called when the run shows progress. */
  readonly onActivity?: () => void;
}

/**
 * Runs the test a fix claim names, at the claimed commit, confined like an
 * agent and without credentials.
 */
export type RunClaimedTest = (claim: ClaimedTest) => Promise<FixClaimObservation["run"]>;

/** What {@link createCheckoutPorts} joins. */
export interface CheckoutPortOptions {
  /** Every host here is the one the write guard wrapped; a push through any other is refused. */
  readonly forges: Pick<ForgeRegistry, "get">;
  readonly workspaces: Pick<WorkspaceManager, "acquire">;
  /** The host's git for one repository, with that repository's push policy. Called once per checkout. */
  hostGitFor(repo: RepoRef): HostGit;
  readonly git: GitRunner;
  readonly artifacts: Pick<ArtifactStore, "save">;
  /** Where the commit of a shadow run is kept. */
  readonly shadowCommits: Pick<ShadowCommitStore, "save" | "read">;
  readonly clock: Clock;
  /** A larger patch is not stored. */
  readonly maxPatchBytes: number;
  /** Absent: claims are observed as `not-run`, so none is ever verified and no thread is resolved. */
  readonly runClaimedTest?: RunClaimedTest;
  /** Rebuilds a conflicted lockfile. Absent: such a conflict needs a person. */
  readonly regenerate?: (job: RebuildJob) => Promise<boolean>;
  /** Runs `checks.commands` on the commit a push would send. Absent: asking for the checks fails. */
  readonly runFixChecks?: RunFixChecks;
}

/** The checkout members of the handlers' agent-step ports. */
export interface CheckoutPorts {
  readonly checkouts: CheckoutPort;
  readonly fixCheckouts: FixCheckoutPort;
  /** Checkouts for a branch update: only host git works in them. */
  readonly syncCheckouts: Pick<SyncStepPorts, "acquire">;
  readonly unpushedCheckouts: UnpushedCheckoutPort;
}

/** The host's answer to a push in the handler's words. A changed git directory is not an ordinary refusal. */
function toFixOutcome(outcome: PushOutcome): FixPushOutcome {
  switch (outcome.kind) {
    case "shadowed":
      return { kind: "would-push", head: outcome.head, files: outcome.files };
    case "refused":
      return outcome.violations.some((violation) => violation.rule === "git-dir-changed")
        ? { kind: "tampered" }
        : {
            kind: "refused",
            violations: outcome.violations.map(({ rule, action, path, basis, importedBy }) => ({
              ...{ rule, action },
              // Paths are untrusted text: they go on only where the notice needs them.
              ...(path === undefined || basis === undefined
                ? {}
                : { helper: { path, basis, ...(importedBy === undefined ? {} : { importedBy }) } }),
            })),
          };
    default:
      return outcome;
  }
}

/** A repository path a claim may name as its test. Anything else cannot be looked up. */
function isRepoPath(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (text === "" || /[\u0000-\u001f\u007f\\:]/u.test(text)) return false;
  return text.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * Builds the review and fix handlers' checkouts over the workspace module.
 *
 * Invariants:
 * - A checkout is at the requested commit or `acquire` throws
 *   (`HeadMovedError`, classified as superseded).
 * - The credential for fetching is asked for when a checkout is made and the
 *   one for pushing inside `push`, immediately before the push, every time: a
 *   long agent run can outlive a short-lived token. A dry run asks for none.
 * - `dry-run` never sends, also when the repository has gone live meanwhile.
 * - A claimed commit counts only when it is on that head and not on the base
 *   branch, whose tip is read from the remote once per checkout.
 * - A claim is observed only against the head the host itself pushed (or
 *   would have pushed). What cannot be determined is null, never false.
 * - No credential is part of anything handed to an agent.
 * - A commit of shadow mode is checked out only when the stored one was built
 *   on the requested head and passes every check of `unbundleCommit`.
 * - An agent works in the checkout of a base merge only on a conflict the
 *   host laid out, and the host makes the merge commit from its files.
 * - A base merge is pushed as the merge of the tip this checkout fetched, so
 *   the push policy never judges what the base branch brought in.
 */
export function createCheckoutPorts(options: CheckoutPortOptions): CheckoutPorts {
  const { forges, workspaces, git, artifacts, clock } = options;

  const acquire = async (request: Omit<CheckoutRequest, "profile">): Promise<WorkspaceLease> => {
    const { pull } = request;
    const { repo } = pull.ref;
    const host = forges.get(repo.forgeId);
    const credentials = await host.identity.gitCredentials(repo);
    return workspaces.acquire({
      repo,
      threadKey: request.threadKey,
      owner: { kind: "job", id: request.jobId },
      remoteUrl: host.repo.cloneUrl(repo),
      ...(credentials === null ? {} : { credentials }),
      branch: pull.headBranch,
      headSha: request.headSha,
      // The branch of a fork is not in this repository; the forge's own ref for the head is.
      headRef: pull.headIsFork ? host.repo.prHeadRefspec(pull.ref) : null,
      signal: request.signal,
    });
  };
  const directories = (lease: WorkspaceLease) => ({
    cwd: lease.workspace.path,
    scratchDir: lease.workspace.tempDir,
    release: () => lease.release(),
  });

  /** One push of what the workspace holds; `dry-run` never sends. */
  const pushFrom = async (
    workspace: Workspace,
    hostGit: HostGit,
    mode: "send" | "dry-run",
    options: Omit<PushRequest, "host" | "auth">,
  ): Promise<PushOutcome | null> => {
    const host = forges.get(workspace.repo.forgeId);
    const { remoteUrl, repo } = workspace;
    try {
      if (mode === "dry-run") {
        return await hostGit.checkPush(workspace, { host, remoteUrl, ...options });
      }
      const credentials = await host.identity.pushCredentials(repo);
      return await hostGit.push(workspace, {
        ...{ host, auth: { url: remoteUrl, credentials } },
        ...options,
      });
    } catch (error) {
      if (error instanceof PushOutcomeUnknownError) return null;
      throw error;
    }
  };

  /** Runs the operator's checks on `commit`, for the job of `request`. */
  const runChecks = async (
    { jobId, signal, onActivity }: Pick<CheckoutRequest, "jobId" | "signal" | "onActivity">,
    workspace: Workspace,
    commit: string,
  ): Promise<CheckRun> => {
    const { runFixChecks } = options;
    if (runFixChecks === undefined) throw new Error("no runner of the checks is composed");
    const more = onActivity === undefined ? {} : { onActivity };
    return runFixChecks({ workspace, commit, jobId, signal, ...more });
  };

  const syncCheckout = (
    request: Omit<CheckoutRequest, "profile">,
    lease: WorkspaceLease,
  ): SyncCheckout => {
    const { workspace } = lease;
    const { signal, pull } = request;
    const { repo } = pull.ref;
    const hostGit = options.hostGitFor(repo);
    const { regenerate } = options;
    const how: MergeOptions = { signal };
    if (regenerate !== undefined) {
      const { jobId, onActivity } = request;
      const forJob = { jobId, signal, ...(onActivity === undefined ? {} : { onActivity }) };
      Object.assign(how, {
        regenerate: (job: Parameters<RegenerateLockfile>[0]) => regenerate({ ...job, ...forJob }),
      });
    }
    /** The fetched tip of the base branch, and the merge of it that is on the branch. */
    let theirs: string | null = null;
    let merge: Pick<PushRequest, "mergedBase" | "regenerated" | "commit"> | null = null;
    const fetched = (): string => {
      if (theirs === null) throw new Error("the base branch was not merged yet");
      return theirs;
    };
    return {
      ...directories(lease),
      mergeBase: async () => {
        const credentials = await forges.get(repo.forgeId).identity.gitCredentials(repo);
        const auth = {
          url: workspace.remoteUrl,
          ...(credentials === null ? {} : { credentials }),
        };
        const merged = await hostGit.mergeBase(workspace, pull.baseBranch, auth, how);
        const { kind, theirs: baseSha } = merged;
        theirs = baseSha;
        if (kind !== "merged") return { kind, baseSha };
        merge = { mergedBase: baseSha, regenerated: merged.regenerated };
        return { kind, baseSha, head: merged.head };
      },
      openConflict: async () => {
        const open = await hostGit.openConflict(workspace, fetched(), signal);
        return regenerate === undefined && open.lockfiles.length > 0
          ? { ...open, regenerates: false }
          : open;
      },
      conclude: async () => {
        const mergedBase = fetched();
        const done = await hostGit.concludeMerge(workspace, mergedBase, how);
        if (done.kind === "unresolved") return done;
        // The checks run code of the pull request before the push: only the commit they saw is pushed.
        merge = { mergedBase, regenerated: done.regenerated, commit: done.head };
        return { kind: "merged", head: done.head };
      },
      runChecks: (commit) => runChecks(request, workspace, commit),
      push: async (mode) => {
        if (merge === null) throw new Error("there is no base merge to push");
        const outcome = await pushFrom(workspace, hostGit, mode, { ...merge, signal });
        return outcome === null ? { kind: "unknown" } : toFixOutcome(outcome);
      },
    };
  };

  /** `workspace` is the lease's own, or that workspace moved to a commit of shadow mode. */
  const fixCheckout = (
    request: CheckoutRequest,
    lease: WorkspaceLease,
    workspace: Workspace = lease.workspace,
  ): FixCheckout => {
    const remoteSha = request.headSha;
    const unpushed = workspace.headSha !== remoteSha;
    const { signal } = request;
    const { repo } = request.pull.ref;
    const host = forges.get(repo.forgeId);
    const hostGit = options.hostGitFor(repo);
    /** The head the host pushed or would have pushed; claims are measured against nothing else. */
    let landed: string | null = null;
    /** The commit a dry run accepted: the only one that may be kept. */
    let accepted: string | null = null;
    let base: Promise<string> | undefined;
    const readBaseTip = async (): Promise<string> => {
      const credentials = await host.identity.gitCredentials(repo);
      const auth = { url: workspace.remoteUrl, ...(credentials === null ? {} : { credentials }) };
      return hostGit.baseTip(workspace, request.pull.baseBranch, auth, signal);
    };
    /** The tip of the base branch, read once per checkout and only when something needs it. */
    const baseTip = (): Promise<string> => (base ??= readBaseTip());
    return {
      ...directories(lease),
      commitLeftovers: () => hostGit.commitLeftovers(workspace, LEFTOVERS_MESSAGE, signal),
      pendingDiff: () => hostGit.pendingDiff(workspace, signal),
      head: () => hostGit.head(workspace, signal),
      runChecks: async (commit) => {
        // Nothing was committed, so nothing would be pushed.
        if (commit === workspace.headSha) return { kind: "none" };
        return runChecks(request, workspace, commit);
      },
      push: async (mode, commit) => {
        if (mode === "send" && unpushed) {
          throw new Error("a commit of shadow mode is never pushed");
        }
        const check = { commit, baseTip, expectedRemoteHead: remoteSha, signal };
        const outcome = await pushFrom(workspace, hostGit, mode, check);
        if (outcome === null) return { kind: "unknown" };
        // Compared with the remote head, the start of this round is itself new: it is no change.
        if (outcome.kind === "shadowed" && outcome.head === workspace.headSha) {
          return { kind: "nothing-to-push", head: outcome.head };
        }
        if (outcome.kind === "pushed" || outcome.kind === "shadowed") landed = outcome.head;
        accepted = outcome.kind === "shadowed" ? outcome.head : null;
        return toFixOutcome(outcome);
      },
      keepCommit: async () => {
        if (accepted === null) throw new Error("no dry run accepted a commit to keep");
        const commit = { headSha: accepted, remoteSha };
        const limits = { maxBytes: MAX_SHADOW_BUNDLE_BYTES, signal };
        const bundled = await bundleCommit(git, workspace, commit, limits);
        if (bundled === "too-large") return bundled;
        await options.shadowCommits.save(request.threadKey, bundled, clock.now());
        return "kept";
      },
      preserve: (reason) =>
        captureWork(
          {
            git,
            clock,
            maxPatchBytes: options.maxPatchBytes,
            artifacts: {
              savePreservedWork: async (work) => {
                const id = randomUUID();
                // One entry per checkout: a retried job keeps the work of each of its runs.
                const saved = await artifacts.save({
                  ...{ id, threadKey: work.threadKey, runId: `${request.jobId}:${id}` },
                  ...{ headSha: work.baseSha, baseSha: work.baseSha },
                  ...{ patch: work.patch, createdAt: work.createdAt },
                });
                return { id: saved.id };
              },
            },
          },
          workspace,
          reason,
          // Not the job's signal: an aborted job is exactly when work must be kept.
        ),
      observeClaim: async ({ sha, test, testName }) => {
        if (landed === null) {
          return { shaOnBranch: null, testExists: null, run: { kind: "not-run" } };
        }
        const tip = await baseTip();
        // A commit the base already has is not this pull request's work.
        const shaOnBranch =
          (await hostGit.contains(workspace, landed, sha, signal)) &&
          !(await hostGit.contains(workspace, tip, sha, signal));
        const testExists =
          test === undefined || !isRepoPath(test)
            ? null
            : await hostGit.hasFile(workspace, sha, test, signal);
        const { runClaimedTest } = options;
        const run: FixClaimObservation["run"] =
          runClaimedTest !== undefined &&
          shaOnBranch &&
          testExists === true &&
          test !== undefined &&
          testName !== undefined
            ? await runClaimedTest({
                ...{ workspace, sha, base: tip, test, testName, signal, jobId: request.jobId },
                startHead: workspace.headSha,
                ...(request.onActivity === undefined ? {} : { onActivity: request.onActivity }),
              })
            : { kind: "not-run" };
        return { shaOnBranch, testExists, run };
      },
    };
  };

  /** Checks out a stored commit and hands it to `use`; null when it is gone or damaged. */
  const openStored = async <T>(
    request: UnpushedCheckoutRequest,
    use: (lease: WorkspaceLease, placed: Workspace) => T,
  ): Promise<(T & Pick<UnpushedCheckout, "files" | "diff">) | null> => {
    const { pull, threadKey, commitSha, signal } = request;
    const stored = await options.shadowCommits.read(threadKey, commitSha);
    if (stored?.remoteSha !== request.headSha) return null;
    const lease = await acquire(request);
    try {
      const { repo } = pull.ref;
      await unbundleCommit(git, lease.workspace, stored, signal);
      const credentials = await forges.get(repo.forgeId).identity.gitCredentials(repo);
      const auth = {
        url: lease.workspace.remoteUrl,
        ...(credentials === null ? {} : { credentials }),
      };
      const hostGit = options.hostGitFor(repo);
      const base = await hostGit.baseTip(lease.workspace, pull.baseBranch, auth, signal);
      const placed = await placeCommit(git, lease.workspace, commitSha, signal);
      const change = await changeAgainst(git, placed, base, signal);
      return { ...use(lease, placed), ...change };
    } catch (error) {
      await lease.release();
      if (error instanceof BundleDamagedError) return null;
      throw error;
    }
  };
  const unpushedCheckouts: UnpushedCheckoutPort = {
    acquire: (request) => openStored(request, directories),
    acquireFix: (request) =>
      openStored(request, (lease, placed) => fixCheckout(request, lease, placed)),
  };

  return {
    unpushedCheckouts,
    checkouts: { acquire: async (request) => directories(await acquire(request)) },
    syncCheckouts: {
      acquire: async (request) => {
        let lease: WorkspaceLease;
        try {
          lease = await acquire(request);
        } catch (error) {
          if (error instanceof HeadMovedError) return { movedTo: error.actual };
          throw error;
        }
        try {
          return syncCheckout(request, lease);
        } catch (error) {
          await lease.release();
          throw error;
        }
      },
    },
    fixCheckouts: {
      acquire: async (request) => {
        const lease = await acquire(request);
        try {
          return fixCheckout(request, lease);
        } catch (error) {
          await lease.release();
          throw error;
        }
      },
    },
  };
}

/** What {@link composeCheckouts} takes from the composition root. */
export interface ComposeCheckoutsInput {
  /** Where agents' working trees live. */
  readonly workRoot: string;
  /** Where the host's git directories live; outside `workRoot`. Both must exist. */
  readonly hostRoot: string;
  /** The guarded registry of `composeForges`. */
  readonly forges: Pick<ForgeRegistry, "get">;
  readonly tracker: ResourceTracker;
  readonly artifacts: Pick<ArtifactStore, "save">;
  readonly shadowCommits: Pick<ShadowCommitStore, "save" | "read">;
  readonly clock: Clock;
  readonly log: Logger;
  readonly hostname: string;
  /** The host environment; the git runner picks its own allowlist from it. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** Recorded on commits the host makes. */
  readonly identity: CommitIdentity;
  /** What may leave the host for a repository, from configuration only. */
  pushPolicyFor(repo: RepoRef): PushPolicy;
  readonly maxPatchBytes: number;
  /** The lockfiles of a repository, from configuration only. Absent: none is known. */
  readonly lockfilesFor?: (repo: RepoRef) => readonly LockfileRegeneration[];
  /** Runs the commands of `lockfilesFor`. Absent: a conflicted lockfile needs a person. */
  readonly rebuild?: Pick<
    LockfileRebuildOptions,
    "processHost" | "tracker" | "inspect" | "platform"
  > & {
    /** The programs those commands start. Each is looked up once, here. */
    readonly programs: readonly string[];
  };
  /**
   * A lock other workers honour, with what needs one: the shared object
   * cache and kept checkouts. Absent: every checkout is ephemeral and fetched
   * from the remote, which needs no lock.
   */
  readonly shared?: {
    readonly lock: AdvisoryLock;
    readonly cache: CachePolicy;
    readonly policy: WorkspacePolicy;
  };
  /**
   * Checks a fix claim by running the test it names; see
   * `createClaimTestRunner`. Absent: no claim is ever verified.
   */
  readonly claimTests?: Pick<
    ClaimTestOptions,
    "processHost" | "tracker" | "inspect" | "platform" | "settingsFor"
  >;
  /** Runs the operator's checks before a push; see `createFixChecks`. Absent: asking for them fails. */
  readonly fixChecks?: Pick<
    FixCheckOptions,
    "processHost" | "tracker" | "inspect" | "platform" | "settingsFor"
  >;
  /** Replaces the way a claim is checked. Tests only. */
  readonly runClaimedTest?: RunClaimedTest;
  /** Replaces the process boundary git runs through. Tests only. */
  readonly exec?: Exec;
}

/**
 * Builds the workspace module from the roots and joins it to the handlers'
 * ports. Nothing is created on disk until a checkout is asked for.
 *
 * @throws when a root does not exist or one lies inside the other.
 */
export async function composeCheckouts(input: ComposeCheckoutsInput): Promise<CheckoutPorts> {
  const { clock, log, tracker, shared } = input;
  const git = new GitRunner({ exec: input.exec ?? new NodeExec(), hostEnv: input.hostEnv });
  const lock = new KeyedLock(
    shared?.lock ?? (() => Promise.reject(new Error("no cross-process lock is composed"))),
  );
  const layout = await resolveWorkRoot(input.workRoot, input.hostRoot);
  const parts = { git, layout, lock, tracker, clock, log, host: input.hostname };
  const cache = new MirrorCache({
    ...parts,
    policy: shared?.cache ?? { enabled: false, maxAgeMs: 0, ttlMs: 0 },
  });
  const { hostname, hostEnv, identity } = input;
  const runClaimedTest =
    input.claimTests === undefined
      ? input.runClaimedTest
      : createClaimTestRunner({
          ...{ git, layout, log, hostname, hostEnv, identity },
          ...input.claimTests,
        });
  const runFixChecks =
    input.fixChecks === undefined
      ? undefined
      : createFixChecks({
          ...{ git, layout, log, hostname, hostEnv, identity },
          ...input.fixChecks,
        });
  const { rebuild } = input;
  // Found before any pull request is checked out, and never inside a checkout.
  const programs = new Map<string, string>();
  if (rebuild !== undefined) {
    const places = { env: hostEnv, platform: rebuild.platform };
    const untrusted = [layout.root, layout.hostRoot];
    for (const program of new Set(rebuild.programs)) {
      const file = findAuditProgram(program, { ...places, untrusted });
      if (file === null) log.event("lockfile.program-missing", { program });
      else programs.set(program, file);
    }
  }
  return createCheckoutPorts({
    forges: input.forges,
    workspaces: new GitWorkspaceManager({
      ...{ ...parts, cache },
      policy: shared?.policy ?? { mode: "ephemeral" },
    }),
    hostGitFor: (repo) =>
      new GitHost({
        ...{ git, log, identity: input.identity },
        lockfiles: withPrograms(input.lockfilesFor?.(repo) ?? [], programs),
        pushPolicy: input.pushPolicyFor(repo),
      }),
    shadowCommits: input.shadowCommits,
    ...{ git, clock, artifacts: input.artifacts, maxPatchBytes: input.maxPatchBytes },
    ...(runClaimedTest === undefined ? {} : { runClaimedTest }),
    ...(rebuild === undefined
      ? {}
      : {
          regenerate: createLockfileRebuild({
            ...{ git, layout, log, hostname: input.hostname },
            ...{ hostEnv: input.hostEnv, identity: input.identity, ...rebuild },
          }),
        }),
    ...(runFixChecks === undefined ? {} : { runFixChecks }),
  });
}
