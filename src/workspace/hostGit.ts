import type { Logger } from "../core/types.js";
import type { CommitIdentity, GitAuth, GitRunner } from "./git.js";
import { GitError, splitOutput } from "./git.js";
import { readPushFacts } from "./inspect.js";
import type { PushPolicy } from "./policy.js";
import { evaluatePushPolicy } from "./policy.js";
import { assertFullSha, assertSafeBranchName } from "./refs.js";
import type {
  HostGit,
  LockfileRegeneration,
  MergeOptions,
  MergeOutcome,
  MergePrediction,
  PushOutcome,
  PushRequest,
  Workspace,
} from "./types.js";

const BASE_REF = "refs/hail/base";
const REMOTE_REF = "refs/hail/remote";

/** What the host git operations need. */
export interface GitHostOptions {
  readonly git: GitRunner;
  readonly log: Logger;
  /** Recorded on merge commits the host creates. */
  readonly identity: CommitIdentity;
  /** Lockfiles that are regenerated instead of merged as text. */
  readonly lockfiles: readonly LockfileRegeneration[];
  readonly pushPolicy: PushPolicy;
}

const lower = (text: string): string => text.toLowerCase();

/** The host's own git operations on a workspace: merge, predict, inspect, push. */
export class GitHost implements HostGit {
  private readonly options: GitHostOptions;

  constructor(options: GitHostOptions) {
    this.options = options;
  }

  async head(workspace: Workspace, signal?: AbortSignal): Promise<string> {
    return this.options.git.text(["rev-parse", "--verify", "HEAD^{commit}"], at(workspace, signal));
  }

  async unpushedCommits(workspace: Workspace, signal?: AbortSignal): Promise<string[]> {
    const listed = await this.options.git.run(
      ["rev-list", "--first-parent", `${workspace.headSha}..HEAD`],
      at(workspace, signal),
    );
    return splitOutput(listed.stdout, "line");
  }

  async remoteHead(
    workspace: Workspace,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const listed = await this.options.git.run(
      ["ls-remote", "--", auth.url, `refs/heads/${workspace.branch}`],
      { ...at(workspace, signal), auth, transfer: true },
    );
    const line = splitOutput(listed.stdout, "line")[0];
    return line === undefined ? null : (line.split(/\s+/u)[0] ?? null);
  }

  async fetchBranch(
    workspace: Workspace,
    branch: string,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string> {
    assertSafeBranchName(branch, "the branch");
    const local = at(workspace, signal);
    await this.options.git.run(
      ["fetch", "--no-tags", "--force", "--", auth.url, `+refs/heads/${branch}:${BASE_REF}`],
      { ...local, auth, transfer: true },
    );
    return this.options.git.text(["rev-parse", "--verify", `${BASE_REF}^{commit}`], local);
  }

  async predictMerge(
    repoDir: string,
    ours: string,
    theirs: string,
    signal?: AbortSignal,
  ): Promise<MergePrediction> {
    assertFullSha(ours, "ours");
    assertFullSha(theirs, "theirs");
    const result = await this.options.git.run(
      ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs],
      { cwd: repoDir, okExitCodes: [0, 1], ...(signal === undefined ? {} : { signal }) },
    );
    const [tree = "", ...conflicted] = splitOutput(result.stdout, "nul");
    return result.exitCode === 0
      ? { clean: true, tree }
      : { clean: false, conflictedPaths: [...new Set(conflicted)] };
  }

  async mergeBase(
    workspace: Workspace,
    baseBranch: string,
    auth: GitAuth,
    options: MergeOptions = {},
  ): Promise<MergeOutcome> {
    assertSafeBranchName(baseBranch, "the base branch");
    return this.fetchAndMerge(workspace, `refs/heads/${baseBranch}`, BASE_REF, auth, options);
  }

  async mergeRemoteHead(
    workspace: Workspace,
    auth: GitAuth,
    options: MergeOptions = {},
  ): Promise<MergeOutcome> {
    return this.fetchAndMerge(
      workspace,
      `refs/heads/${workspace.branch}`,
      REMOTE_REF,
      auth,
      options,
    );
  }

  private async fetchAndMerge(
    workspace: Workspace,
    source: string,
    into: string,
    auth: GitAuth,
    options: MergeOptions,
  ): Promise<MergeOutcome> {
    const { git } = this.options;
    const local = at(workspace, options.signal);
    await git.run(["fetch", "--no-tags", "--force", "--", auth.url, `+${source}:${into}`], {
      ...local,
      auth,
      transfer: true,
    });
    const theirs = await git.text(["rev-parse", "--verify", `${into}^{commit}`], local);
    return this.mergeCommit(workspace, theirs, options);
  }

  /**
   * Merges a commit into the checked-out branch. Merge, never rebase: the
   * existing commits are kept as they are. On a conflict the working tree
   * is restored unless only regenerable lockfiles conflict.
   */
  private async mergeCommit(
    workspace: Workspace,
    theirs: string,
    options: MergeOptions,
  ): Promise<MergeOutcome> {
    const { git, identity, log } = this.options;
    const local = at(workspace, options.signal);
    if (await git.test(["merge-base", "--is-ancestor", theirs, "HEAD"], local)) {
      return { kind: "up-to-date", theirs };
    }
    const forkPoint = await git.text(["merge-base", "HEAD", theirs], local);
    const names = async (to: string): Promise<string[]> =>
      splitOutput(
        (await git.run(["diff", "--name-only", "--no-renames", "-z", forkPoint, to], local)).stdout,
        "nul",
      );
    const incoming = new Set(await names(theirs));
    const bothSides = (await names("HEAD")).filter((file) => incoming.has(file));

    const merged = await git.run(["merge", "--no-ff", "--no-commit", theirs], {
      ...local,
      identity,
      okExitCodes: [0, 1],
    });
    const abort = async (): Promise<void> => {
      await git.run(["merge", "--abort"], local).catch(() => undefined);
    };
    const conflicted = splitOutput(
      (await git.run(["diff", "--name-only", "--diff-filter=U", "-z"], local)).stdout,
      "nul",
    );
    if (merged.exitCode !== 0 && conflicted.length === 0) {
      await abort();
      throw new GitError("merge", {
        exitCode: 1,
        stderr: merged.stderr,
        timedOut: false,
        transient: false,
      });
    }

    const rules = this.options.lockfiles;
    const ruleFor = (file: string): LockfileRegeneration | undefined =>
      rules.find((rule) => lower(file.slice(file.lastIndexOf("/") + 1)) === lower(rule.lockfile));
    const realConflicts = conflicted.filter((file) => ruleFor(file) === undefined);
    // A lockfile both sides changed is rebuilt even when its text merged cleanly.
    const toRegenerate = [...new Set([...conflicted, ...bothSides])].filter(
      (file) => ruleFor(file) !== undefined,
    );
    if (realConflicts.length > 0 || (toRegenerate.length > 0 && options.regenerate === undefined)) {
      if (conflicted.length > 0) {
        await abort();
        return {
          kind: "conflict",
          theirs,
          conflictedPaths: conflicted,
          lockfilesOnly: realConflicts.length === 0,
        };
      }
      // Clean text merge and nobody to regenerate: keep the merge as git made it.
      toRegenerate.length = 0;
    }
    for (const file of toRegenerate) {
      const rule = ruleFor(file);
      if (rule === undefined || options.regenerate === undefined) continue;
      // Start from the incoming version, then let the package manager rebuild it.
      await git.run(["checkout", "--theirs", "--", file], local);
      const ok = await options.regenerate({ workspace, lockfile: file, command: rule.command });
      if (!ok) {
        await abort();
        log.event("workspace.lockfile.regenerate-failed", { thread: workspace.threadKey });
        return { kind: "conflict", theirs, conflictedPaths: conflicted, lockfilesOnly: true };
      }
      await git.run(["add", "--", file], local);
    }
    await git.run(["commit", "--no-edit", "--no-verify", "--quiet"], { ...local, identity });
    return {
      kind: "merged",
      theirs,
      head: await this.head(workspace, options.signal),
      regenerated: toRegenerate,
    };
  }

  async push(workspace: Workspace, request: PushRequest): Promise<PushOutcome> {
    const { git, log, pushPolicy } = this.options;
    const local = at(workspace, request.signal);
    const expected = request.expectedRemoteHead ?? workspace.headSha;
    assertFullSha(expected, "the expected remote head");
    const facts = await readPushFacts(git, {
      repoDir: workspace.path,
      expectedBranch: workspace.branch,
      startHead: workspace.headSha,
      remoteHead: expected,
      gitDirFingerprint: request.gitDirFingerprint,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    if (facts.newHead === expected) return { kind: "nothing-to-push", head: expected };
    const violations = evaluatePushPolicy(facts, pushPolicy);
    if (violations.length > 0) {
      log.event("workspace.push.refused", {
        thread: workspace.threadKey,
        rules: [...new Set(violations.map((violation) => violation.rule))],
      });
      return { kind: "refused", violations };
    }

    // Check, then act: the remote must still be where the run believes it is.
    const before = await this.remoteHead(workspace, request.auth, request.signal);
    if (before !== expected) return { kind: "head-moved", remoteHead: before };
    const target = `refs/heads/${workspace.branch}`;
    try {
      // A plain push: no force flag of any kind, so the remote can only move forward.
      await git.run(
        ["push", "--no-verify", "--atomic", "--", request.auth.url, `${facts.newHead}:${target}`],
        {
          ...local,
          auth: request.auth,
          transfer: true,
        },
      );
    } catch (error) {
      if (request.signal?.aborted === true) throw error;
      // A push that failed after it was sent has an unknown outcome. Read, do not guess.
      const after = await this.remoteHead(workspace, request.auth, request.signal);
      if (after === expected) throw error;
      if (after !== facts.newHead) return { kind: "head-moved", remoteHead: after };
    }
    const confirmed = await this.remoteHead(workspace, request.auth, request.signal);
    if (confirmed !== facts.newHead) return { kind: "head-moved", remoteHead: confirmed };
    log.event("workspace.pushed", { thread: workspace.threadKey, head: facts.newHead });
    return { kind: "pushed", head: facts.newHead, files: facts.files.length };
  }
}

function at(workspace: Workspace, signal?: AbortSignal): { cwd: string; signal?: AbortSignal } {
  return signal === undefined ? { cwd: workspace.path } : { cwd: workspace.path, signal };
}
