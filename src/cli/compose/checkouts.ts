import { randomUUID } from "node:crypto";

import type { ArtifactStore } from "../../core/artifacts.js";
import { MAX_SHADOW_BUNDLE_BYTES } from "../../core/shadowCommits.js";
import type { ShadowCommitStore } from "../../core/shadowCommits.js";
import type { Clock, Logger, ResourceTracker } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import type {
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
import { PushOutcomeUnknownError } from "../../workspace/types.js";
import type {
  CachePolicy,
  CommitIdentity,
  HostGit,
  LockfileRegeneration,
  PushOutcome,
  PushPolicy,
  Workspace,
  WorkspaceLease,
  WorkspaceManager,
  WorkspacePolicy,
} from "../../workspace/types.js";

/** The message of the commit the host makes from what an agent left in its tree. Fixed: no agent text in it. */
const LEFTOVERS_MESSAGE = "fix: address review findings";

/**
 * Runs the test a fix claim names, at the claimed commit, confined like an
 * agent and without credentials.
 */
export type RunClaimedTest = (claim: {
  readonly workspace: Workspace;
  readonly sha: string;
  readonly test: string | undefined;
}) => Promise<FixClaimObservation["run"]>;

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
}

/** The checkout members of the handlers' agent-step ports. */
export interface CheckoutPorts {
  readonly checkouts: CheckoutPort;
  readonly fixCheckouts: FixCheckoutPort;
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
            violations: outcome.violations.map(({ rule, action }) => ({ rule, action })),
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
 * - A claim is observed only against the head the host itself pushed (or
 *   would have pushed). What cannot be determined is null, never false.
 * - No credential is part of anything handed to an agent.
 * - A commit of shadow mode is checked out only when the stored one was built
 *   on the requested head and passes every check of `unbundleCommit`.
 */
export function createCheckoutPorts(options: CheckoutPortOptions): CheckoutPorts {
  const { forges, workspaces, git, artifacts, clock } = options;

  const acquire = async (request: CheckoutRequest): Promise<WorkspaceLease> => {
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
      push: async (mode) => {
        let outcome: PushOutcome;
        try {
          if (mode === "dry-run") {
            const { remoteUrl } = workspace;
            const check = { host, remoteUrl, baseTip, expectedRemoteHead: remoteSha, signal };
            outcome = await hostGit.checkPush(workspace, check);
            // Compared with the remote head, the start of this round is itself new: it is no change.
            if (outcome.kind === "shadowed" && outcome.head === workspace.headSha) {
              return { kind: "nothing-to-push", head: outcome.head };
            }
          } else {
            if (unpushed) throw new Error("a commit of shadow mode is never pushed");
            const credentials = await host.identity.pushCredentials(repo);
            const auth = { url: workspace.remoteUrl, credentials };
            outcome = await hostGit.push(workspace, { host, auth, baseTip, signal });
          }
        } catch (error) {
          if (error instanceof PushOutcomeUnknownError) return { kind: "unknown" };
          throw error;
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
      observeClaim: async ({ sha, test }) => {
        if (landed === null) {
          return { shaOnBranch: null, testExists: null, run: { kind: "not-run" } };
        }
        const shaOnBranch = await hostGit.contains(workspace, landed, sha, signal);
        const testExists =
          test === undefined || !isRepoPath(test)
            ? null
            : await hostGit.hasFile(workspace, sha, test, signal);
        // A named test that is missing, or is no repository path, is never handed to the runner.
        const provable = shaOnBranch && (test === undefined || testExists === true);
        const run: FixClaimObservation["run"] =
          provable && options.runClaimedTest !== undefined
            ? await options.runClaimedTest({ workspace, sha, test })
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
  readonly lockfiles?: readonly LockfileRegeneration[];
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
  return createCheckoutPorts({
    forges: input.forges,
    workspaces: new GitWorkspaceManager({
      ...{ ...parts, cache },
      policy: shared?.policy ?? { mode: "ephemeral" },
    }),
    hostGitFor: (repo) =>
      new GitHost({
        ...{ git, log, identity: input.identity },
        lockfiles: input.lockfiles ?? [],
        pushPolicy: input.pushPolicyFor(repo),
      }),
    shadowCommits: input.shadowCommits,
    ...{ git, clock, artifacts: input.artifacts, maxPatchBytes: input.maxPatchBytes },
    ...(input.runClaimedTest === undefined ? {} : { runClaimedTest: input.runClaimedTest }),
  });
}
