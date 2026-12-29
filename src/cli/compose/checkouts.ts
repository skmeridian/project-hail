import { randomUUID } from "node:crypto";

import type { ArtifactStore } from "../../core/artifacts.js";
import { SETTLED_CONFLICT_RUN } from "../../core/artifacts.js";
import { MAX_SHADOW_BUNDLE_BYTES, MAX_SHADOW_PATCH_BYTES } from "../../core/shadowCommits.js";
import type { ShadowCommitStore } from "../../core/shadowCommits.js";
import type { BuildResultStore } from "../../core/buildResults.js";
import type { Clock, Logger, ResourceTracker } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import type {
  FixCheckout,
  FixCheckoutPort,
  FixPushOutcome,
} from "../../pipeline/handlers/fixPorts.js";
import type { BaseCheckoutPort } from "../../pipeline/handlers/planTurn.js";
import type { LoneRunPort } from "../../pipeline/handlers/loneRun.js";
import type {
  Checkout,
  CheckoutPort,
  CheckoutRequest,
  UnpushedCheckout,
  UnpushedCheckoutPort,
  UnpushedCheckoutRequest,
} from "../../pipeline/handlers/ports.js";
import type { ConflictCheckout, ResolvePorts } from "../../pipeline/handlers/syncPorts.js";
import type { FixClaimObservation } from "../../pipeline/protocol/claims.js";
import type { BuildCheckoutPort } from "../../pipeline/handlers/buildPorts.js";
import type { PushDecision } from "../../security/gate.js";
import { measureChange } from "../../pipeline/limits/measure.js";
import type { SizeExclusions } from "../../pipeline/limits/sizeTypes.js";
import { readBaseChanges } from "../../workspace/baseChanges.js";
import { readTakenNames } from "../../workspace/takenNames.js";
import { MirrorCache } from "../../workspace/cache.js";
import { captureWork } from "../../workspace/capture.js";
import { readChangeFacts } from "../../workspace/changeFacts.js";
import { bundleCommit, BundleDamagedError, unbundleCommit } from "../../workspace/commitBundle.js";
import { commitChange } from "../../workspace/commitChange.js";
import { comparisonTree } from "../../workspace/ownChange.js";
import type { Exec } from "../../workspace/exec.js";
import { NodeExec } from "../../workspace/exec.js";
import { GitRunner } from "../../workspace/git.js";
import { WorkspaceTamperedError } from "../../workspace/agentRepo.js";
import { GitHost } from "../../workspace/hostGit.js";
import type { AdvisoryLock } from "../../workspace/lock.js";
import { KeyedLock } from "../../workspace/lock.js";
import { GitWorkspaceManager } from "../../workspace/manager.js";
import { resolveWorkRoot } from "../../workspace/paths.js";
import { changeAgainst, placeCommit } from "../../workspace/unpushedCheckout.js";
import { HeadMovedError, PushOutcomeUnknownError } from "../../workspace/types.js";
import { isCommitId } from "../../util/commitId.js";
import type {
  CachePolicy,
  CommitIdentity,
  HostGit,
  MergeOptions,
  MergeOutcome,
  LockfileRegeneration,
  PushOutcome,
  PushPolicy,
  PushRequest,
  ReleaseOptions,
  Workspace,
  WorkspaceLease,
  WorkspaceManager,
  WorkspacePolicy,
} from "../../workspace/types.js";
import { createClaimTestRunner, createTestRuns } from "./claimTests.js";
import type { ClaimTestOptions } from "./claimTests.js";
import { createFixChecks } from "./fixChecks.js";
import type { FixCheckOptions, RunFixChecks } from "./fixChecks.js";
import { createFixSetup } from "./fixSetup.js";
import type { RunFixSetup } from "./fixSetup.js";
import { createLockfileRebuild } from "./lockfileRebuild.js";
import type { RebuildLockfile } from "./lockfileRebuild.js";
import { createLoneRuns } from "./loneRuns.js";
import type { LoneRunOptions } from "./loneRuns.js";
import { isRepoPath } from "./repoPath.js";
import { createBuildCheckoutPort } from "./buildCheckout.js";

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
  readonly artifacts: Pick<ArtifactStore, "save"> &
    Partial<Pick<ArtifactStore, "latestOpenOn" | "read" | "take" | "entry">>;
  /** What the size limits of a repository leave out. */
  sizeExclusionsFor(repo: RepoRef): SizeExclusions;
  /** Where the commit of a shadow run is kept. */
  readonly shadowCommits: Pick<ShadowCommitStore, "save" | "read">;
  readonly buildResults?: BuildResultStore;
  readonly clock: Clock;
  readonly log: Logger;
  /** A larger patch is not stored. */
  readonly maxPatchBytes: number;
  /** Absent: claims are observed as `not-run`, so none is ever verified and no thread is resolved. */
  readonly runClaimedTest?: RunClaimedTest;
  /** Runs one test in the files of a commit; see `createTestRuns`. Absent: no `loneRuns`. */
  readonly testRuns?: LoneRunOptions["runsOf"];
  /** The configured test helper paths used when a build test is overlaid on its base. */
  readonly testPathsFor?: (repo: RepoRef) => readonly string[];
  readonly scanBuildPush: (repo: RepoRef, diff: string) => PushDecision;
  /** Runs `checks.commands` on the commit a push would send. Absent: asking for the checks fails. */
  readonly runFixChecks?: RunFixChecks;
  /** Runs `checks.setup` in a fixer's checkout. Absent: the agent starts without it. */
  readonly runFixSetup?: RunFixSetup;
  /** Runs the operator's command for a lockfile of a merge. Absent: no lockfile is rebuilt. */
  readonly rebuildLockfile?: RebuildLockfile;
}

/** The checkout members of the handlers' agent-step ports. */
export interface CheckoutPorts {
  readonly checkouts: CheckoutPort;
  readonly baseCheckouts: BaseCheckoutPort;
  readonly fixCheckouts: FixCheckoutPort;
  /** Host-owned working copies and stored results for issue builds. */
  readonly buildCheckouts: BuildCheckoutPort;
  /** Checkouts for a merge of the base branch. An agent works in one only on a conflict the host laid out. */
  readonly syncCheckouts: Pick<ResolvePorts, "acquire">;
  readonly unpushedCheckouts: UnpushedCheckoutPort;
  /** Null when no way to run tests is composed. */
  readonly loneRuns: LoneRunPort | null;
}

/** The host's answer to a push in the handler's words. A changed git directory is not an ordinary refusal. */
export function toFixOutcome(outcome: PushOutcome): FixPushOutcome {
  switch (outcome.kind) {
    case "shadowed":
      return { kind: "would-push", head: outcome.head, files: outcome.files };
    case "refused":
      return outcome.violations.some((violation) => violation.rule === "git-dir-changed")
        ? { kind: "tampered" }
        : {
            kind: "refused",
            violations: outcome.violations.map(
              ({ rule, action, path, basis, data, importedBy }) => ({
                ...{ rule, action },
                ...(rule === "base-change-lost" && path !== undefined ? { basePath: path } : {}),
                // Paths are untrusted text: they go on only where the notice needs them.
                ...(path === undefined || basis === undefined || data === undefined
                  ? {}
                  : {
                      helper: {
                        path,
                        basis,
                        data,
                        ...(importedBy === undefined ? {} : { importedBy }),
                      },
                    }),
              }),
            ),
          };
    default:
      return outcome;
  }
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
 * - A fix that starts from a base merge is pushed together with that merge,
 *   and the merge is never pushed alone. The push still expects the head the
 *   pull request had.
 * - A base merge is pushed as the merge of the tip this checkout fetched, so
 *   the push policy never judges what the base branch brought in. After an
 *   agent worked on a conflict, only the commit the host made of its files is.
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
  /** The tip of the base branch, read from the remote now. */
  const baseTipOf = async (request: CheckoutRequest, workspace: Workspace): Promise<string> => {
    const { repo } = request.pull.ref;
    const credentials = await forges.get(repo.forgeId).identity.gitCredentials(repo);
    const auth = { url: workspace.remoteUrl, ...(credentials === null ? {} : { credentials }) };
    const hostGit = options.hostGitFor(repo);
    return hostGit.baseTip(workspace, request.pull.baseBranch, auth, request.signal);
  };
  /** `workspace` is the lease's own, or that workspace moved to a commit of shadow mode. */
  const directories = (
    request: CheckoutRequest,
    lease: WorkspaceLease,
    workspace: Workspace = lease.workspace,
  ): Checkout => ({
    cwd: lease.workspace.path,
    scratchDir: lease.workspace.tempDir,
    baseChanges: async (limits) =>
      readBaseChanges(git, workspace, await baseTipOf(request, workspace), limits, request.signal),
    takenNames: async () =>
      readTakenNames(git, workspace, await baseTipOf(request, workspace), request.signal),
    contains: (sha: string) =>
      options
        .hostGitFor(request.pull.ref.repo)
        .contains(workspace, workspace.headSha, sha, request.signal),
    // The host's git directory, never the directory an agent is given.
    readAt: (commit, path) =>
      options.hostGitFor(request.pull.ref.repo).readFile(workspace, commit, path, request.signal),
    blobAt: (commit, path) =>
      options.hostGitFor(request.pull.ref.repo).blobOf(workspace, commit, path, request.signal),
    mergeBase: async () => {
      const tip = await baseTipOf(request, workspace);
      const read = await git.run(["merge-base", tip, workspace.headSha], {
        cwd: workspace.hostDir,
        gitDir: workspace.gitDir,
        signal: request.signal,
        okExitCodes: [0, 1],
      });
      const sha = read.stdout.trim();
      return read.exitCode === 0 && isCommitId(sha) ? sha : "unknown";
    },
    workspaceId: lease.workspace.resourceId,
    release: (options?: ReleaseOptions) => lease.release(options),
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

  /** How a base merge rebuilds the lockfiles both sides changed. */
  const mergeOptions = (
    forJob: { readonly jobId: string; readonly onActivity?: () => void },
    signal: AbortSignal,
  ): MergeOptions => {
    const { rebuildLockfile } = options;
    return {
      signal,
      ...(rebuildLockfile === undefined
        ? {}
        : { regenerate: (job) => rebuildLockfile({ ...job, ...forJob, signal }) }),
    };
  };
  /**
   * Merges the tip of the base branch into the workspace. Nothing is pushed.
   *
   * @param hostGit The one that pushes later: it remembers which lockfiles it rebuilt here.
   */
  const mergeBaseInto = async (
    hostGit: HostGit,
    request: Omit<CheckoutRequest, "profile">,
    workspace: Workspace,
    merging: MergeOptions,
  ): Promise<MergeOutcome> => {
    const { repo } = request.pull.ref;
    const credentials = await forges.get(repo.forgeId).identity.gitCredentials(repo);
    const auth = { url: workspace.remoteUrl, ...(credentials === null ? {} : { credentials }) };
    const { baseBranch } = request.pull;
    return hostGit.mergeBase(workspace, baseBranch, auth, merging);
  };

  const syncCheckout = (
    request: Omit<CheckoutRequest, "profile">,
    lease: WorkspaceLease,
  ): ConflictCheckout => {
    const { workspace } = lease;
    const { signal, pull } = request;
    const { repo } = pull.ref;
    const hostGit = options.hostGitFor(repo);
    /** The tip of the base branch that `mergeBase` fetched. */
    let theirs: string | null = null;
    const fetched = (): string => {
      if (theirs === null) throw new Error("the base branch was not merged yet");
      return theirs;
    };
    /** The merge this checkout made: the only commit it pushes. */
    let made: { readonly mergedBase: string; readonly commit: string } | null = null;
    /** Whether a dry run accepted `made`. */
    let accepted = false;
    const { jobId, onActivity } = request;
    const forJob = { jobId, ...(onActivity === undefined ? {} : { onActivity }) };
    const merging = (signal: AbortSignal): MergeOptions => mergeOptions(forJob, signal);
    return {
      cwd: workspace.path,
      scratchDir: workspace.tempDir,
      workspaceId: workspace.resourceId,
      release: (given) => lease.release(given),
      mergeBase: async (signal) => {
        made = null;
        const merged = await mergeBaseInto(hostGit, request, workspace, merging(signal));
        const { kind, theirs: baseSha } = merged;
        theirs = baseSha;
        if (kind !== "merged") return { kind, baseSha };
        made = { mergedBase: baseSha, commit: merged.head };
        return { kind, baseSha, head: merged.head };
      },
      openConflict: () => hostGit.openConflict(workspace, fetched(), signal),
      conclude: async (signal) => {
        const mergedBase = fetched();
        made = null;
        const done = await hostGit.concludeMerge(workspace, merging(signal));
        if (done.kind === "unresolved") return done;
        made = { mergedBase, commit: done.head };
        return { kind: "merged", head: done.head, untouched: done.untouched };
      },
      runChecks: async (commit, signal) => {
        const { runFixChecks } = options;
        if (runFixChecks === undefined) throw new Error("no runner of the checks is composed");
        const compareWith = fetched();
        return runFixChecks({ workspace, commit, proofs: [], compareWith, signal, ...forJob });
      },
      keepSettled: async () => {
        if (made === null || !accepted) throw new Error("no dry run accepted a merge to keep");
        const { mergedBase, commit } = made;
        const local = { cwd: workspace.hostDir, gitDir: workspace.gitDir, signal };
        try {
          const own = await comparisonTree(git, local, workspace.headSha, commit, () =>
            Promise.resolve(mergedBase),
          );
          const limits = { maxBytes: options.maxPatchBytes, signal };
          const { patch } = await commitChange(git, workspace, { from: own, to: commit }, limits);
          if (patch === null) return "too-large";
          const id = randomUUID();
          await artifacts.save({
            ...{ id, threadKey: request.threadKey, runId: `${SETTLED_CONFLICT_RUN}${jobId}:${id}` },
            ...{ headSha: workspace.headSha, baseSha: workspace.headSha },
            ...{ patch, createdAt: clock.now() },
          });
          return "kept";
        } catch (error) {
          if (signal.aborted) throw error;
          const reason = error instanceof Error ? error.name : "unknown";
          options.log.event("resolve.patch-missing", { head: commit, reason });
          return "failed";
        }
      },
      push: async (mode) => {
        if (made === null) throw new Error("there is no base merge to push");
        const outcome = await pushFrom(workspace, hostGit, mode, { ...made, signal });
        accepted = outcome?.kind === "shadowed";
        return outcome === null ? { kind: "unknown" } : toFixOutcome(outcome);
      },
    };
  };

  /** As in {@link directories}. */
  const fixCheckout = (
    request: CheckoutRequest,
    lease: WorkspaceLease,
    workspace: Workspace = lease.workspace,
    onBase: FixCheckout["onBase"] = null,
    hostGit = options.hostGitFor(request.pull.ref.repo),
  ): FixCheckout => {
    const remoteSha = request.headSha;
    const start = workspace.headSha;
    // A merge the host made here is sent with the fix; a commit of shadow mode never is.
    const unpushed = start !== remoteSha && onBase?.kind !== "merged";
    const { signal } = request;
    const { repo } = request.pull.ref;
    /** The head the host pushed or would have pushed; claims are measured against nothing else. */
    let landed: string | null = null;
    /** The commit a dry run accepted: the only one that may be kept. */
    let accepted: string | null = null;
    let base: Promise<string> | undefined;
    /** The tip of the base branch, read once per checkout and only when something needs it. */
    const baseTip = (): Promise<string> => (base ??= baseTipOf(request, workspace));
    const { jobId, onActivity } = request;
    const forJob = { jobId, ...(onActivity === undefined ? {} : { onActivity }) };
    let setupLeft = false;
    return {
      ...directories(request, lease, workspace),
      ...{ start, onBase },
      release: (given) => lease.release(setupLeft ? { processLeft: true } : given),
      prepare: async (signal) => {
        const { runFixSetup } = options;
        if (runFixSetup === undefined) return { kind: "ready" };
        const onLeft = (): void => {
          setupLeft = true;
        };
        return runFixSetup({ workspace, hostGit, signal, onLeft, ...forJob });
      },
      commitLeftovers: () => hostGit.commitLeftovers(workspace, LEFTOVERS_MESSAGE, signal),
      pendingDiff: () => hostGit.pendingDiff(workspace, signal),
      head: () => hostGit.head(workspace, signal),
      broughtCommits: (start, head) => hostGit.commitsBrought(workspace, start, head, signal),
      measure: async (commit) => {
        const exclusions = options.sizeExclusionsFor(repo);
        const { lockfiles } = exclusions;
        const baseSha = await baseTip();
        const at = { ...workspace, headSha: commit };
        const measured = async (since: { readonly since?: string }) => {
          const facts = await readChangeFacts(git, at, { baseSha, lockfiles, signal, ...since });
          return measureChange(facts.files, exclusions, facts);
        };
        return {
          round: await measured({ since: workspace.headSha }),
          pull: await measured({}),
        };
      },
      runChecks: async (commit, proofs, signal) => {
        // Nothing was committed, so nothing would be pushed.
        if (commit === workspace.headSha) return { kind: "none" };
        const { runFixChecks } = options;
        if (runFixChecks === undefined) throw new Error("no runner of the checks is composed");
        return runFixChecks({ workspace, commit, proofs, signal, ...forJob });
      },
      push: async (mode, commit) => {
        if (mode === "send" && unpushed) {
          throw new Error("a commit of shadow mode is never pushed");
        }
        // An empty commit, or a change that was taken back, is no fix: it would move the head
        // and cost a review for nothing. Nor is the base merge alone.
        const changesNothing =
          commit === start
            ? onBase?.kind === "merged"
            : await hostGit.sameFiles(workspace, start, commit, signal).catch((error: unknown) => {
                // The push below looks at the git directory itself, and gives that answer.
                if (error instanceof WorkspaceTamperedError) return false;
                throw error;
              });
        if (changesNothing) return { kind: "nothing-to-push", head: remoteSha };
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
        // Only people read the patch, so the round goes on without one.
        const change = await commitChange(
          git,
          workspace,
          { from: remoteSha, to: accepted },
          { maxBytes: MAX_SHADOW_PATCH_BYTES, signal },
        ).catch((error: unknown) => {
          if (signal.aborted) throw error;
          const reason = error instanceof Error ? error.name : "unknown";
          options.log.event("fix.shadow-patch-missing", { head: bundled.headSha, reason });
          return null;
        });
        await options.shadowCommits.save(request.threadKey, bundled, change, clock.now());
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
        const full = await hostGit.resolveCommit(workspace, sha, signal);
        // A commit the base already has is not this pull request's work.
        const shaOnBranch =
          full !== null &&
          (await hostGit.contains(workspace, landed, full, signal)) &&
          !(await hostGit.contains(workspace, tip, full, signal));
        const testExists =
          test === undefined || !isRepoPath(test)
            ? null
            : full !== null && (await hostGit.hasFile(workspace, full, test, signal));
        const { runClaimedTest } = options;
        const run: FixClaimObservation["run"] =
          runClaimedTest !== undefined &&
          shaOnBranch &&
          testExists === true &&
          test !== undefined &&
          testName !== undefined
            ? await runClaimedTest({
                ...{
                  workspace,
                  sha: full,
                  base: tip,
                  test,
                  testName,
                  signal,
                  jobId: request.jobId,
                },
                startHead: workspace.headSha,
                ...(request.onActivity === undefined ? {} : { onActivity: request.onActivity }),
              })
            : { kind: "not-run" };
        return { shaOnBranch, testExists, run };
      },
      sourceFile: async (file) => {
        if (!isRepoPath(file)) return null;
        // Not the commit of a round that is not pushed: its author must not cite a file it just added.
        return hostGit.fileMode(workspace, landed ?? start, file, signal);
      },
    };
  };

  /** Checks out a stored commit and hands it to `use`; null when it is gone or damaged. */
  const openStored = async <T>(
    request: UnpushedCheckoutRequest,
    use: (lease: WorkspaceLease, placed: Workspace) => T,
  ): Promise<(T & Pick<UnpushedCheckout, "files" | "diff">) | null> => {
    const { threadKey, commitSha, signal } = request;
    const stored = await options.shadowCommits.read(threadKey, commitSha);
    if (stored?.remoteSha !== request.headSha) return null;
    const lease = await acquire(request);
    try {
      await unbundleCommit(git, lease.workspace, stored, signal);
      const base = await baseTipOf(request, lease.workspace);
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
    acquire: (request) =>
      openStored(request, (lease, placed) => directories(request, lease, placed)),
    acquireFix: (request) =>
      openStored(request, (lease, placed) => fixCheckout(request, lease, placed)),
  };

  const { testRuns: runsOf, log } = options;
  const buildTestRuns = options.testRuns;
  const buildRunChecks = options.runFixChecks;
  const buildRunSetup = options.runFixSetup;
  const buildResults = options.buildResults;
  const buildTestPathsFor = options.testPathsFor;
  return {
    buildCheckouts: createBuildCheckoutPort({
      ...{ forges, workspaces, git, artifacts, clock, log },
      ...(buildResults === undefined ? {} : { results: buildResults }),
      hostGitFor: (repo) => options.hostGitFor(repo),
      sizeExclusionsFor: (repo) => options.sizeExclusionsFor(repo),
      maxPatchBytes: options.maxPatchBytes,
      ...(buildTestRuns === undefined ? {} : { testRuns: buildTestRuns }),
      ...(buildTestPathsFor === undefined ? {} : { testPathsFor: buildTestPathsFor }),
      scanPush: options.scanBuildPush,
      ...(buildRunChecks === undefined ? {} : { runFixChecks: buildRunChecks }),
      ...(buildRunSetup === undefined ? {} : { runFixSetup: buildRunSetup }),
    }),
    unpushedCheckouts,
    loneRuns:
      runsOf === undefined
        ? null
        : createLoneRuns({
            ...{ acquire, forges, runsOf, log },
            hostGitFor: (repo) => options.hostGitFor(repo),
          }),
    baseCheckouts: {
      acquire: async ({ repo, threadKey, jobId, branch, commit, signal }) => {
        const host = forges.get(repo.forgeId);
        const credentials = await host.identity.gitCredentials(repo);
        let lease: WorkspaceLease;
        try {
          lease = await workspaces.acquire({
            ...{ repo, threadKey, branch, signal },
            ...{ headSha: commit, headRef: null },
            owner: { kind: "job", id: jobId },
            remoteUrl: host.repo.cloneUrl(repo),
            ...(credentials === null ? {} : { credentials }),
          });
        } catch (error) {
          if (error instanceof HeadMovedError) return null;
          throw error;
        }
        const { workspace } = lease;
        return {
          cwd: workspace.path,
          scratchDir: workspace.tempDir,
          workspaceId: workspace.resourceId,
          release: (given) => lease.release(given),
        };
      },
    },
    checkouts: { acquire: async (request) => directories(request, await acquire(request)) },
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
          if (request.onNewestBase !== true) return fixCheckout(request, lease);
          const { workspace } = lease;
          const { jobId, onActivity, signal } = request;
          const forJob = { jobId, ...(onActivity === undefined ? {} : { onActivity }) };
          const hostGit = options.hostGitFor(request.pull.ref.repo);
          const merging = mergeOptions(forJob, signal);
          const merged = await mergeBaseInto(hostGit, request, workspace, merging);
          const { kind, theirs: baseSha } = merged;
          const start = kind === "merged" ? hostGit.startingAt(workspace, merged.head) : workspace;
          return fixCheckout(request, lease, start, { kind, baseSha }, hostGit);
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
  readonly artifacts: Pick<ArtifactStore, "save"> &
    Partial<Pick<ArtifactStore, "latestOpenOn" | "read" | "take" | "entry">>;
  readonly shadowCommits: Pick<ShadowCommitStore, "save" | "read">;
  readonly buildResults?: BuildResultStore;
  readonly clock: Clock;
  readonly log: Logger;
  readonly hostname: string;
  /** The host environment; the git runner picks its own allowlist from it. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** Recorded on commits the host makes. */
  readonly identity: CommitIdentity;
  /** What may leave the host for a repository, from configuration only. */
  pushPolicyFor(repo: RepoRef): PushPolicy;
  /** What the size limits of a repository leave out, from configuration only. */
  sizeExclusionsFor(repo: RepoRef): SizeExclusions;
  /** Scans the full saved build diff before a new branch is published. */
  scanBuildPush(repo: RepoRef, diff: string): PushDecision;
  readonly maxPatchBytes: number;
  /** The lockfiles of a repository, which no agent merges as text; see `toLockfileRules`. */
  lockfilesFor(repo: RepoRef): readonly LockfileRegeneration[];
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
    "processHost" | "tracker" | "inspect" | "platform" | "settingsFor" | "runAs"
  >;
  /**
   * Runs the operator's checks before a push, and the commands that rebuild
   * lockfiles; see `createFixChecks` and `createLockfileRebuild`. Absent:
   * asking for the checks fails, and no lockfile is rebuilt.
   */
  readonly fixChecks?: Pick<
    FixCheckOptions,
    "processHost" | "tracker" | "inspect" | "platform" | "settingsFor" | "runAs"
  >;
  /** Replaces the way a claim is checked. Tests only. */
  readonly runClaimedTest?: RunClaimedTest;
  /** Replaces single-test runs in checkout tests. */
  readonly testRuns?: LoneRunOptions["runsOf"];
  /** The base configured test helper paths for issue proof overlays. */
  readonly claimTestPathsFor?: (repo: RepoRef) => readonly string[];
  /** Replaces the process boundary git runs through. Tests only. */
  readonly exec?: Exec;
  /** Checkouts are group-writable for `workspace.run_as`. Absent: the host alone. */
  readonly shareAgentTree?: boolean;
  readonly openAgentTree?: (directory: string) => Promise<void>;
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
          ...{ git, layout, clock, log, hostname, hostEnv, identity },
          ...input.claimTests,
        });
  const testRuns =
    input.testRuns !== undefined
      ? input.testRuns
      : input.claimTests === undefined
        ? undefined
        : createTestRuns({
            ...{ git, layout, clock, log, hostname, hostEnv, identity },
            ...input.claimTests,
          });
  const forChecks =
    input.fixChecks === undefined
      ? undefined
      : { ...{ git, layout, clock, log, hostname, hostEnv, identity }, ...input.fixChecks };
  return createCheckoutPorts({
    forges: input.forges,
    workspaces: new GitWorkspaceManager({
      ...{ ...parts, cache },
      policy: shared?.policy ?? { mode: "ephemeral" },
      ...(input.shareAgentTree === true ? { shareWithAgent: true } : {}),
      ...(input.openAgentTree === undefined ? {} : { openAgentTree: input.openAgentTree }),
    }),
    hostGitFor: (repo) =>
      new GitHost({
        ...{ git, log, identity: input.identity },
        lockfiles: input.lockfilesFor(repo),
        pushPolicy: input.pushPolicyFor(repo),
      }),
    shadowCommits: input.shadowCommits,
    ...(input.buildResults === undefined ? {} : { buildResults: input.buildResults }),
    ...(input.claimTestPathsFor === undefined
      ? {}
      : { testPathsFor: (repo: RepoRef) => input.claimTestPathsFor?.(repo) ?? [] }),
    ...(input.claimTests === undefined
      ? {}
      : { testPathsFor: (repo: RepoRef) => input.claimTests?.settingsFor(repo).testPaths ?? [] }),
    sizeExclusionsFor: (repo) => input.sizeExclusionsFor(repo),
    scanBuildPush: (repo, diff) => input.scanBuildPush(repo, diff),
    ...{ git, clock, artifacts: input.artifacts, maxPatchBytes: input.maxPatchBytes },
    log,
    ...(runClaimedTest === undefined ? {} : { runClaimedTest }),
    ...(testRuns === undefined ? {} : { testRuns }),
    ...(forChecks === undefined
      ? {}
      : {
          runFixChecks: createFixChecks(forChecks),
          runFixSetup: createFixSetup(forChecks),
          rebuildLockfile: createLockfileRebuild(forChecks),
        }),
  });
}
