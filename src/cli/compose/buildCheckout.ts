import { isFullCommitId } from "../../util/commitId.js";
import { randomUUID } from "node:crypto";

import type { ArtifactStore } from "../../core/artifacts.js";
import { applyPreservedWork, captureWork } from "../../workspace/capture.js";
import { bundleCommit, BundleDamagedError, unbundleCommit } from "../../workspace/commitBundle.js";
import type { BuildResultStore } from "../../core/buildResults.js";
import { MAX_BUILD_BUNDLE_BYTES } from "../../core/buildResults.js";
import { buildBranchName } from "../../core/buildOpen.js";
import type { Clock, Logger } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import type { BuiltTest } from "../../pipeline/types/results.js";
import type { TestRun } from "../../pipeline/build/judgeProof.js";
import type {
  BuildCheckout,
  BuildCheckoutPort,
  BuildCheckoutRequest,
  BuildPushOutcome,
  BuildTestProof,
} from "../../pipeline/handlers/buildPorts.js";
import type {
  CheckRun,
  FixPushOutcome,
  PreparedCheckout,
  PreserveOutcome,
} from "../../pipeline/handlers/fixPorts.js";
import type { ChangeMeasure, SizeExclusions } from "../../pipeline/limits/sizeTypes.js";
import { measureChange } from "../../pipeline/limits/measure.js";
import type { GitRunner } from "../../workspace/git.js";
import type { HostGit, WorkspaceLease, WorkspaceManager } from "../../workspace/types.js";
import { HeadMovedError, PushOutcomeUnknownError } from "../../workspace/types.js";
import { placeCommit } from "../../workspace/unpushedCheckout.js";
import { readChangeFacts } from "../../workspace/changeFacts.js";
import { mergeTrees } from "../../workspace/treeMerge.js";
import { assertSealed } from "../../workspace/agentRepo.js";
import { isRepoPath } from "./repoPath.js";
import { pathMatcher } from "../../workspace/glob.js";
import type { RunFixChecks } from "./fixChecks.js";
import type { RunFixSetup } from "./fixSetup.js";
import type { LoneRunOptions } from "./loneRuns.js";
import type { RunOutcome, TestTarget } from "./claimTests.js";
import { toFixOutcome } from "./checkouts.js";
import type { PushDecision } from "../../security/gate.js";

/** The message of the commit the host makes from what the builder left in its tree. Fixed: no agent text in it. */
const LEFTOVERS_MESSAGE = "feat: add the rest of the planned change";

/** Dependencies for one issue build checkout. */
export interface BuildCheckoutOptions {
  readonly forges: Pick<ForgeRegistry, "get">;
  readonly workspaces: Pick<WorkspaceManager, "acquire">;
  readonly hostGitFor: (repo: RepoRef) => HostGit;
  readonly git: GitRunner;
  readonly artifacts: Pick<ArtifactStore, "save"> &
    Partial<Pick<ArtifactStore, "latestOpenOn" | "read" | "take" | "entry">>;
  readonly results?: BuildResultStore;
  readonly clock: Clock;
  readonly log: Logger;
  readonly testRuns?: LoneRunOptions["runsOf"];
  readonly testPathsFor?: (repo: RepoRef) => readonly string[];
  readonly runFixChecks?: RunFixChecks;
  readonly runFixSetup?: RunFixSetup;
  readonly sizeExclusionsFor: (repo: RepoRef) => SizeExclusions;
  readonly maxPatchBytes: number;
  readonly scanPush: (repo: RepoRef, diff: string) => PushDecision;
}

/** Composes the host-owned checkout for building one issue result. */
export function createBuildCheckoutPort(options: BuildCheckoutOptions): BuildCheckoutPort {
  const acquireLease = async (request: BuildCheckoutRequest): Promise<WorkspaceLease | null> => {
    const host = options.forges.get(request.repo.forgeId);
    const credentials = await host.identity.gitCredentials(request.repo);
    try {
      return await options.workspaces.acquire({
        repo: request.repo,
        threadKey: request.threadKey,
        owner: { kind: "job", id: request.jobId },
        remoteUrl: host.repo.cloneUrl(request.repo),
        ...(credentials === null ? {} : { credentials }),
        branch: buildBranchName(request.issue, request.round),
        headRef: `refs/heads/${request.defaultBranch}`,
        headSha: request.baseSha,
        // The default branch moves on while a build runs, and its saved work stays good.
        orAncestor: true,
        signal: request.signal,
      });
    } catch (error) {
      if (error instanceof HeadMovedError) return null;
      throw error;
    }
  };

  const makeCheckout = (
    request: BuildCheckoutRequest,
    lease: WorkspaceLease,
    restoredCommit: string = request.baseSha,
  ): BuildCheckout => {
    const { workspace } = lease;
    const hostGit = options.hostGitFor(request.repo);
    let accepted: string | null = null;
    let setupLeft = false;
    const forJob = { jobId: request.jobId };
    const testTarget = (test: BuiltTest): TestTarget => ({
      workspace,
      base: request.baseSha,
      test: test.file,
      testName: test.name,
      jobId: request.jobId,
      signal: request.signal,
    });
    return {
      cwd: workspace.path,
      scratchDir: workspace.tempDir,
      workspaceId: workspace.resourceId,
      release: (given) => lease.release(setupLeft ? { processLeft: true } : given),
      prepare: async (signal): Promise<PreparedCheckout> => {
        const setup = options.runFixSetup;
        if (setup === undefined) return { kind: "ready" };
        return setup({
          workspace,
          hostGit,
          signal,
          onLeft: () => {
            setupLeft = true;
          },
          ...forJob,
        });
      },
      commitLeftovers: () => hostGit.commitLeftovers(workspace, LEFTOVERS_MESSAGE, request.signal),
      pendingDiff: () => hostGit.pendingDiff(workspace, request.signal),
      head: () => hostGit.head(workspace, request.signal),
      changed: async (commit) => {
        try {
          const facts = await readChangeFacts(
            options.git,
            { ...workspace, headSha: commit },
            {
              baseSha: request.baseSha,
              lockfiles: options.sizeExclusionsFor(request.repo).lockfiles,
              signal: request.signal,
            },
          );
          const paths = facts.files.flatMap(({ path, oldPath }) =>
            oldPath === undefined ? [path] : [oldPath, path],
          );
          const listed = await options.git.run(
            ["ls-tree", "-r", "-z", "--name-only", "--full-tree", request.baseSha],
            { cwd: workspace.hostDir, gitDir: workspace.gitDir, signal: request.signal },
          );
          const before = new Set(listed.stdout.split("\0"));
          const files = facts.files.map(({ path }) => path);
          return {
            paths: [...new Set(paths)],
            added: files.filter((path) => !before.has(path)),
            // Null lines are a binary file: what it lost cannot be said.
            shortened: facts.files.flatMap(({ path, oldPath = path, deletedLines }) =>
              before.has(oldPath) && deletedLines !== 0 ? [oldPath] : [],
            ),
          };
        } catch {
          return null;
        }
      },
      textAt: async (file, commit) => {
        try {
          const result = await hostGit.readFile(workspace, commit, file, request.signal);
          if (result.kind !== "text" || Buffer.byteLength(result.text, "utf8") > 256 * 1024)
            return null;
          return result.text;
        } catch {
          return null;
        }
      },
      measure: async (commit): Promise<ChangeMeasure> => {
        const exclusions = options.sizeExclusionsFor(request.repo);
        const facts = await readChangeFacts(
          options.git,
          { ...workspace, headSha: commit },
          {
            baseSha: request.baseSha,
            lockfiles: exclusions.lockfiles,
            signal: request.signal,
          },
        );
        return measureChange(facts.files, exclusions, facts);
      },
      runChecks: async (commit, signal): Promise<CheckRun> => {
        if (options.runFixChecks === undefined)
          throw new Error("no runner of the checks is composed");
        return options.runFixChecks({
          ...{ workspace, commit, proofs: [], signal, compareWith: request.baseSha },
          ...forJob,
        });
      },
      judge: async (commit): Promise<FixPushOutcome> => {
        if (await hostGit.sameFiles(workspace, request.baseSha, commit, request.signal)) {
          accepted = null;
          return { kind: "nothing-to-push", head: request.baseSha };
        }
        const outcome = await hostGit.checkPush(workspace, {
          host: options.forges.get(request.repo.forgeId),
          remoteUrl: workspace.remoteUrl,
          commit,
          expectedRemoteHead: request.baseSha,
          baseTip: () => Promise.resolve(request.baseSha),
          signal: request.signal,
        });
        const mapped = toFixOutcome(outcome);
        accepted = mapped.kind === "would-push" ? mapped.head : null;
        return mapped;
      },
      publish: async (branch, commit): Promise<BuildPushOutcome> => {
        const diff = await options.git.text(
          ["diff", "--binary", "--full-index", request.baseSha, commit, "--"],
          { cwd: workspace.hostDir, gitDir: workspace.gitDir, signal: request.signal },
        );
        const scan = options.scanPush(request.repo, diff);
        if (!scan.push) {
          return {
            kind: "refused",
            violations: [{ rule: "secret-literal", action: "refuse" }],
          };
        }
        try {
          const host = options.forges.get(request.repo.forgeId);
          const credentials = await host.identity.pushCredentials(request.repo);
          const outcome = await hostGit.pushNewBranch(workspace, {
            ...{ host, auth: { url: workspace.remoteUrl, credentials } },
            ...{ branch, base: request.baseSha, commit },
            baseTip: () => Promise.resolve(request.baseSha),
            signal: request.signal,
          });
          return outcome.kind === "shadowed" ? { ...outcome, kind: "would-push" } : outcome;
        } catch (error) {
          if (error instanceof PushOutcomeUnknownError) return { kind: "unknown" };
          throw error;
        }
      },
      mergesCleanly: async (tip): Promise<"clean" | "conflict" | "unread"> => {
        if (!isFullCommitId(tip)) return "unread";
        try {
          await assertSealed(workspace.gitDir, workspace.gitDirSeal);
          const host = options.forges.get(request.repo.forgeId);
          const credentials = await host.identity.gitCredentials(request.repo);
          await options.git.run(
            ["fetch", "--no-tags", "--no-write-fetch-head", "--", workspace.remoteUrl, tip],
            {
              cwd: workspace.hostDir,
              gitDir: workspace.gitDir,
              auth: { url: workspace.remoteUrl, ...(credentials === null ? {} : { credentials }) },
              transfer: true,
              signal: request.signal,
            },
          );
          const merged = await mergeTrees(
            options.git,
            { cwd: workspace.hostDir, gitDir: workspace.gitDir, signal: request.signal },
            { ours: restoredCommit, theirs: tip, attributesFrom: tip },
          );
          return merged.conflictedPaths.length === 0 ? "clean" : "conflict";
        } catch {
          return "unread";
        }
      },
      proveTests: async (commit, tests): Promise<readonly BuildTestProof[]> => {
        const runsOf = options.testRuns;
        const results: BuildTestProof[] = [];
        for (const test of tests) {
          if (!isRepoPath(test.file) || runsOf === undefined) {
            results.push({
              file: test.file,
              name: test.name,
              base: "cannot-run",
              head: "cannot-run",
            });
            continue;
          }
          const runs = runsOf(testTarget(test));
          if (runs === null) {
            results.push({
              file: test.file,
              name: test.name,
              base: "cannot-run",
              head: "cannot-run",
            });
            continue;
          }
          const isTestPath = pathMatcher(options.testPathsFor?.(request.repo) ?? []);
          const old = await runs.at(request.baseSha, {
            from: commit,
            covers: (file) => file === test.file || (isTestPath(file) && !runs.isHarness(file)),
          });
          const head = await runs.at(commit);
          results.push({
            file: test.file,
            name: test.name,
            base: toTestRun(old?.outcome ?? null),
            head: toTestRun(head?.outcome ?? null),
          });
        }
        return results;
      },
      save: async (commit, message) => {
        if (accepted !== commit) throw new Error("no judge accepted this commit to save");
        if (options.results === undefined) throw new Error("no build result store is composed");
        const one = await hostGit.asOneCommit(
          workspace,
          { base: request.baseSha, commit, message },
          request.signal,
        );
        const bundled = await bundleCommit(
          options.git,
          workspace,
          {
            headSha: one,
            remoteSha: request.baseSha,
          },
          { maxBytes: MAX_BUILD_BUNDLE_BYTES, signal: request.signal },
        );
        if (bundled === "too-large") return { kind: "too-large" };
        await options.results.save(
          request.threadKey,
          bundled,
          {
            planDigest: request.planDigest,
            round: request.round,
          },
          options.clock.now(),
        );
        return { kind: "kept", commit: one };
      },
      preserve: (reason): Promise<PreserveOutcome> =>
        captureWork(
          {
            git: options.git,
            clock: options.clock,
            maxPatchBytes: options.maxPatchBytes,
            artifacts: {
              savePreservedWork: async (work) => {
                const id = randomUUID();
                const saved = await options.artifacts.save({
                  id,
                  threadKey: work.threadKey,
                  runId: `${request.jobId}:${id}`,
                  headSha: work.baseSha,
                  baseSha: work.baseSha,
                  patch: work.patch,
                  createdAt: work.createdAt,
                });
                return { id: saved.id };
              },
            },
          },
          workspace,
          reason,
        ),
      resume: async () => {
        if (
          options.artifacts.latestOpenOn === undefined ||
          options.artifacts.read === undefined ||
          options.artifacts.take === undefined
        )
          return "none";
        const saved = await options.artifacts.latestOpenOn(request.threadKey, request.baseSha);
        if (saved === null) return "none";
        if (saved.bytes > options.maxPatchBytes) return "too-large";
        const patch = await options.artifacts.read(saved.id);
        if (patch === null) return "none";
        if (
          !(await options.artifacts.take(saved.id, `${request.jobId}:resume`, options.clock.now()))
        )
          return "none";
        const applied = await applyPreservedWork(
          options.git,
          workspace,
          { baseSha: saved.baseSha, patch },
          request.signal,
        );
        return applied.kind === "applied" ? "applied" : "does-not-apply";
      },
      resumeWork: async (id) => {
        if (options.artifacts.entry === undefined || options.artifacts.read === undefined)
          return false;
        const saved = await options.artifacts.entry(id);
        if (
          saved === null ||
          saved.threadKey !== request.threadKey ||
          saved.baseSha !== request.baseSha
        )
          return false;
        if (saved.bytes > options.maxPatchBytes) return false;
        const patch = await options.artifacts.read(id);
        if (patch === null) return false;
        const applied = await applyPreservedWork(
          options.git,
          workspace,
          { baseSha: saved.baseSha, patch },
          request.signal,
        );
        return applied.kind === "applied";
      },
    };
  };

  return {
    acquire: async (request) => {
      const lease = await acquireLease(request);
      if (lease === null) return null;
      try {
        return makeCheckout(request, lease);
      } catch (error) {
        await lease.release();
        throw error;
      }
    },
    restore: async (request, commit) => {
      const stored = await options.results?.read(request.threadKey, commit);
      if (
        stored === undefined ||
        stored === null ||
        stored.remoteSha !== request.baseSha ||
        stored.planDigest !== request.planDigest ||
        stored.round !== request.round
      )
        return null;
      const lease = await acquireLease(request);
      if (lease === null) return null;
      try {
        await unbundleCommit(options.git, lease.workspace, stored, request.signal);
        const placed = await placeCommit(options.git, lease.workspace, commit, request.signal);
        // As after the build itself: everything is still compared with the base, not with the result.
        const workspace = { ...placed, headSha: request.baseSha };
        return makeCheckout(request, { ...lease, workspace }, commit);
      } catch (error) {
        await lease.release();
        if (error instanceof BundleDamagedError) return null;
        throw error;
      }
    },
  };
}

/** Only what the run showed. Why a file did not load is not known here, and the agent's word on it is no fact. */
function toTestRun(outcome: RunOutcome | null): TestRun {
  if (outcome === null || outcome.kind === "infra-error" || outcome.kind === "not-run")
    return "cannot-run";
  if (outcome.kind === "passed") return "passed";
  if (outcome.kind === "failed") return "assertion-failed";
  if (outcome.kind === "not-found") {
    return outcome.fileFailed ? "load-failed" : "zero-tests";
  }
  return "cannot-run";
}
