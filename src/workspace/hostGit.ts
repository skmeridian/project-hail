import { randomBytes } from "node:crypto";
import { lstat, rm } from "node:fs/promises";
import path from "node:path";

import { isLeaseNotHeld } from "../core/types.js";
import type { Logger } from "../core/types.js";
import {
  assertWritable,
  isIssuedPushCredential,
  sendWhenLive,
  WriteRefusedError,
  writeModeOf,
} from "../forge/writeGuard.js";
import type { CodeHost, RepoRef } from "../forge/types.js";
import { isCommitId } from "../util/commitId.js";
import { conflictOrigins } from "./conflictOrigins.js";
import type { AgentHead } from "./agentRepo.js";
import {
  assertSealed,
  readAgentHead,
  sealGitDir,
  WorkspaceTamperedError,
  writeAgentRepo,
} from "./agentRepo.js";
import type { MergedPair } from "./conflict.js";
import type { CommitIdentity, GitAuth, GitRunner } from "./git.js";
import { GitError, splitOutput } from "./git.js";
import { readRemoteBranch, remoteBranchArgs } from "./defaultBranch.js";
import { pathMatcher } from "./glob.js";
import { readHistory } from "./history.js";
import { readPushFacts } from "./inspect.js";
import type { PushFacts, PushPolicy, PushViolation } from "./policy.js";
import { evaluatePushPolicy } from "./policy.js";
import type { OpenMerge } from "./openMerge.js";
import { readConflicts, readSettlement } from "./openMerge.js";
import { importAgentCommit } from "./quarantine.js";
import { assertFullSha, assertSafeBranchName } from "./refs.js";
import { readRegular } from "./plainFile.js";
import { withScratch } from "./remove.js";
import { restoreTree } from "./restoreTree.js";
import { countNewlyIgnored, stageTree } from "./stage.js";
import { mergeTrees, moveTree, putBlob, takeFiles } from "./treeMerge.js";
import type {
  CommitFile,
  ConcludeOutcome,
  HostGit,
  LockfileRegeneration,
  MergeOptions,
  MergeOutcome,
  OneCommitRequest,
  OpenConflict,
  PushAuth,
  PushCheck,
  PushNewBranchOutcome,
  PushNewBranchRequest,
  PushOutcome,
  PushRequest,
  UnresolvedReason,
  Workspace,
} from "./types.js";
import { remoteRefusal } from "./remoteRefusal.js";
import { PushOutcomeUnknownError } from "./types.js";

/** Fetched commits land under this prefix in a ref that lives for one call. */
const TEMP_REFS = "refs/hail/tmp";

/** At most this many paths go into one log event; the count beside them is complete. */
const MAX_LOGGED_PATHS = 20;
/** The message of the merge commit after a conflict was settled. Fixed: no agent text in it. */
const SETTLED_MESSAGE = "Merge the base branch and settle its conflicts";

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
  /**
   * The commit this host last put each workspace branch on, by git
   * directory. It is what the branch must still point at the next time the
   * host looks; a workspace not seen yet must be at the head it was made at.
   */
  private readonly placed = new Map<string, string>();
  /**
   * Git directories whose working tree holds a merge that is not committed.
   * What is taken from such a tree would look like the agent's own work.
   */
  private readonly unfinished = new Set<string>();
  /** The merges `openConflict` laid out, by git directory. Each is in `unfinished` too. */
  private readonly opened = new Map<string, OpenMerge>();
  /** The blob ids of the lockfiles the host rebuilt, by path. They hold for one checkout only. */
  private readonly rebuilt = new WeakMap<Workspace, Map<string, string>>();

  constructor(options: GitHostOptions) {
    this.options = options;
  }

  async adopt(workspace: Workspace, signal?: AbortSignal): Promise<string | null> {
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    return (await this.adoptAgentHead(workspace, signal)).sha;
  }

  /**
   * Reads the agent repository's head as data and, when it is not the
   * host's own head, takes the new objects over through a copy the host
   * makes (see `importAgentCommit`). Git is never run inside the agent's
   * repository and never reads its object store.
   */
  private async adoptAgentHead(workspace: Workspace, signal?: AbortSignal): Promise<AgentHead> {
    const { git, log } = this.options;
    const local = at(workspace, signal);
    const agent = await readAgentHead(workspace.path);
    const hostHead = await this.verifiedHostHead(workspace, agent, signal);
    if (agent.sha === null || agent.sha === hostHead) return agent;
    const commit = {
      agentDir: path.dirname(workspace.path),
      repoName: path.basename(workspace.path),
      tempDir: path.join(workspace.hostDir, "tmp"),
      host: local,
      sha: agent.sha,
      vouched: [hostHead, workspace.headSha] as const,
    };
    let refused = await importAgentCommit(git, commit);
    // A file may have changed while it was copied. Work is not given up for that: once more.
    if (refused === "not-plain" || refused === "unreadable") {
      refused = await importAgentCommit(git, commit);
    }
    if (refused !== null) {
      log.event("workspace.commit.refused", { thread: workspace.threadKey, reason: refused });
      return { branch: agent.branch, sha: null };
    }
    if (agent.branch === workspace.branch) {
      // Move the host's branch and index to the agent's commit; the working tree already has it.
      // The index is made anew, not updated: one found there is not trusted.
      await rm(path.join(workspace.gitDir, "index"), { force: true });
      await git.run(["reset", "--quiet", agent.sha], inTree(workspace, signal));
      this.placed.set(workspace.gitDir, agent.sha);
    }
    return agent;
  }

  /**
   * The commit the host's branch points at, after proving the host put it
   * there. The seal does not cover refs, `HEAD`, `packed-refs` or the
   * index, because the host changes them itself. So nothing found there is
   * believed: `HEAD` must name the workspace branch, and the branch must be
   * on the commit this host last placed it on (or the head the workspace
   * was made at), or already on the commit the agent's repository names,
   * which is about to be checked as untrusted input anyway. Anything else
   * means the directory was written by someone else.
   */
  private async verifiedHostHead(
    workspace: Workspace,
    agent: AgentHead,
    signal?: AbortSignal,
  ): Promise<string> {
    if (this.unfinished.has(workspace.gitDir)) {
      throw new Error("a merge in this workspace was neither finished nor put back");
    }
    return this.hostTip(workspace, agent, signal);
  }

  /** {@link verifiedHostHead}, also while a merge is open. */
  private async hostTip(
    workspace: Workspace,
    agent: AgentHead,
    signal?: AbortSignal,
  ): Promise<string> {
    const headFile = path.join(workspace.gitDir, "HEAD");
    const text = (await readRegular(headFile, 64 * 1024)) ?? "";
    if (text.trim() !== `ref: refs/heads/${workspace.branch}`) throw new WorkspaceTamperedError();
    const read = await this.options.git.run(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${workspace.branch}^{commit}`],
      { ...at(workspace, signal), okExitCodes: [0, 1, 128] },
    );
    const tip = read.exitCode === 0 ? read.stdout.trim() : "";
    const expected = this.placed.get(workspace.gitDir) ?? workspace.headSha;
    if (tip !== expected && (agent.sha === null || tip !== agent.sha)) {
      throw new WorkspaceTamperedError();
    }
    return tip;
  }

  /**
   * Reads a remote branch's commit from the remote, never from a ref kept
   * in the host's git directory: the remote is asked for the id, the
   * branch is fetched into a ref that exists only for this call, and the
   * two must agree. Throws {@link WorkspaceTamperedError} when they do not
   * and the remote did not simply move in between.
   */
  private async fetchVerified(
    workspace: Workspace,
    source: string,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string> {
    const { git } = this.options;
    const local = at(workspace, signal);
    const remote = { ...local, auth, transfer: true };
    const advertised = async (): Promise<string | null> => {
      const listed = await git.run(["ls-remote", "--", auth.url, source], remote);
      const line = splitOutput(listed.stdout, "line")[0];
      return line === undefined ? null : (line.split(/\s+/u)[0] ?? null);
    };
    const wanted = await advertised();
    const temp = `${TEMP_REFS}/${randomBytes(8).toString("hex")}`;
    let fetched: string;
    try {
      await git.run(
        ["fetch", "--no-tags", "--force", "--", auth.url, `+${source}:${temp}`],
        remote,
      );
      fetched = await git.text(["rev-parse", "--verify", `${temp}^{commit}`], local);
    } finally {
      await git.run(["update-ref", "-d", temp], local).catch(() => undefined);
    }
    if (fetched !== wanted && fetched !== (await advertised())) throw new WorkspaceTamperedError();
    return fetched;
  }

  /**
   * Rebuilds the index from a commit's tree. An index found in the host's
   * git directory is not used: a merge starts from one the host just made.
   */
  private async rebuildIndex(
    workspace: Workspace,
    sha: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await rm(path.join(workspace.gitDir, "index"), { force: true });
    await this.options.git.run(["read-tree", sha], at(workspace, signal));
  }

  /** Checks the seal and adopts the agent's commits; the first step of every operation. */
  private async sync(workspace: Workspace, signal?: AbortSignal): Promise<void> {
    await this.adopt(workspace, signal);
  }

  /**
   * After the host itself moved the branch (a merge), points the agent's
   * throwaway repository at the new head so the agent sees a clean tree.
   */
  private async publishToAgent(workspace: Workspace, signal?: AbortSignal): Promise<string> {
    const head = await this.options.git.text(
      ["rev-parse", "--verify", "HEAD^{commit}"],
      at(workspace, signal),
    );
    this.placed.set(workspace.gitDir, head);
    await rm(path.join(workspace.path, ".git"), { recursive: true, force: true });
    await writeAgentRepo(workspace.path, workspace.gitDir, workspace.branch, head);
    return head;
  }

  async head(workspace: Workspace, signal?: AbortSignal): Promise<string> {
    await this.sync(workspace, signal);
    return this.options.git.text(["rev-parse", "--verify", "HEAD^{commit}"], at(workspace, signal));
  }

  async unpushedCommits(workspace: Workspace, signal?: AbortSignal): Promise<string[]> {
    await this.sync(workspace, signal);
    const listed = await this.options.git.run(
      ["rev-list", "--first-parent", `${workspace.headSha}..HEAD`],
      at(workspace, signal),
    );
    return splitOutput(listed.stdout, "line");
  }

  async commitsBrought(
    workspace: Workspace,
    from: string,
    to: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    // Untrusted ids never become revision syntax. The range is every commit
    // the push brings, not the first-parent line alone.
    assertFullSha(from, "the start");
    assertFullSha(to, "the head");
    await this.sync(workspace, signal);
    const listed = await this.options.git.run(
      ["rev-list", `${from}..${to}`],
      at(workspace, signal),
    );
    const shas = splitOutput(listed.stdout, "line");
    for (const sha of shas) assertFullSha(sha, "a commit the push brings");
    return shas;
  }

  async remoteHead(
    workspace: Workspace,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string | null> {
    return this.remoteHeadOf(workspace, auth, workspace.branch, signal);
  }

  async fetchBranch(
    workspace: Workspace,
    branch: string,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string> {
    assertSafeBranchName(branch, "the branch");
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    return this.fetchVerified(workspace, `refs/heads/${branch}`, auth, signal);
  }

  async mergeBase(
    workspace: Workspace,
    baseBranch: string,
    auth: GitAuth,
    options: MergeOptions = {},
  ): Promise<MergeOutcome> {
    assertSafeBranchName(baseBranch, "the base branch");
    return this.fetchAndMerge(workspace, `refs/heads/${baseBranch}`, auth, {
      ...options,
      fromBase: true,
    });
  }

  startingAt(workspace: Workspace, head: string): Workspace {
    assertFullSha(head, "the commit to start from");
    const placed = { ...workspace, headSha: head };
    const rebuilt = this.rebuilt.get(workspace);
    if (rebuilt !== undefined) this.rebuilt.set(placed, rebuilt);
    return placed;
  }

  async asOneCommit(
    workspace: Workspace,
    { base, commit, message }: OneCommitRequest,
    signal?: AbortSignal,
  ): Promise<string> {
    assertFullSha(base, "the base");
    assertFullSha(commit, "the commit");
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const { git, identity } = this.options;
    const local = at(workspace, signal);
    const tree = await git.text(["rev-parse", "--verify", `${commit}^{tree}`], local);
    return git.text(["commit-tree", "-p", base, "-m", message, tree], { ...local, identity });
  }

  async sameFiles(
    workspace: Workspace,
    one: string,
    other: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    assertFullSha(one, "a commit to compare");
    assertFullSha(other, "a commit to compare");
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const trees = await this.options.git.run(["rev-parse", `${one}^{tree}`, `${other}^{tree}`], {
      ...at(workspace, signal),
      okExitCodes: [0, 128],
    });
    const [first, second] = splitOutput(trees.stdout, "line");
    return trees.exitCode === 0 && first !== undefined && first === second;
  }

  async mergeRemoteHead(
    workspace: Workspace,
    auth: GitAuth,
    options: MergeOptions = {},
  ): Promise<MergeOutcome> {
    return this.fetchAndMerge(workspace, `refs/heads/${workspace.branch}`, auth, {
      ...options,
      fromBase: false,
    });
  }

  private async fetchAndMerge(
    workspace: Workspace,
    source: string,
    auth: GitAuth,
    options: MergeOptions & { readonly fromBase: boolean },
  ): Promise<MergeOutcome> {
    await this.sync(workspace, options.signal);
    const theirs = await this.fetchVerified(workspace, source, auth, options.signal);
    return this.mergeCommit(workspace, theirs, options);
  }

  /**
   * Merges a commit into the checked-out branch. Merge, never rebase: the
   * existing commits are kept as they are. The merge is made of git objects
   * (see {@link mergeTrees}), rebuilt lockfiles included; the working tree
   * is changed only for a merge that is committed.
   */
  private async mergeCommit(
    workspace: Workspace,
    theirs: string,
    options: MergeOptions & { readonly fromBase: boolean },
  ): Promise<MergeOutcome> {
    const { git, identity, log } = this.options;
    const local = at(workspace, options.signal);
    const ours = await git.text(["rev-parse", "--verify", "HEAD^{commit}"], local);
    await this.rebuildIndex(workspace, ours, options.signal);
    if (await git.test(["merge-base", "--is-ancestor", theirs, "HEAD"], local)) {
      return { kind: "up-to-date", theirs };
    }
    const bothSides = await this.changedOnBoth(workspace, ours, theirs, options.signal);

    const { tree, conflictedPaths } = await mergeTrees(git, local, {
      ...{ ours, theirs },
      attributesFrom: options.fromBase ? theirs : null,
    });
    const conflict = (lockfilesOnly: boolean): MergeOutcome => ({
      ...{ kind: "conflict", theirs, conflictedPaths, lockfilesOnly },
    });
    const canRebuild = (file: string): boolean =>
      options.regenerate !== undefined && this.lockfileRule(file)?.command !== undefined;
    if (!conflictedPaths.every(canRebuild)) {
      return conflict(conflictedPaths.every((file) => this.lockfileRule(file) !== undefined));
    }
    // A lockfile both sides changed is rebuilt even when its text merged
    // cleanly. With nobody to rebuild it, the merge stays as git made it.
    const lockfiles = [...new Set([...conflictedPaths, ...bothSides])].filter(canRebuild);
    // A conflicted lockfile holds conflict markers. Its rebuild starts from
    // the incoming side's version; one that merged cleanly stays as merged.
    // When the incoming side deleted the file there is no such version: that
    // is a real conflict, not a regeneration.
    const index = this.scratchIndex(workspace);
    const start = await withScratch([index], () =>
      takeFiles(git, local, tree, { from: theirs, files: conflictedPaths, index }),
    );
    if (start === null) return conflict(false);

    const merged = await this.rebuildLockfiles(
      workspace,
      { tree: start, theirs, lockfiles },
      options,
    );
    if (merged === null) {
      log.event("workspace.lockfile.regenerate-failed", { thread: workspace.threadKey });
      return conflict(true);
    }
    const message = `Merge commit '${theirs}' into ${workspace.branch}`;
    const commit = await git.text(
      ["commit-tree", "-p", ours, "-p", theirs, "-m", message, merged],
      { ...local, identity },
    );
    // From here until the commit is on the branch, the tree is ahead of it.
    this.unfinished.add(workspace.gitDir);
    try {
      await moveTree(git, inTree(workspace, options.signal), ours, merged);
      await git.run(["update-ref", "HEAD", commit, ours], local);
      this.unfinished.delete(workspace.gitDir);
    } catch (error) {
      // Back to the commit the branch is on. Also after an abort, so without its signal. When that
      // fails too, the workspace stays unusable, and the first error counts.
      await moveTree(git, inTree(workspace), merged, ours).then(
        () => this.unfinished.delete(workspace.gitDir),
        () => undefined,
      );
      throw error;
    }
    await this.rememberRebuilt(workspace, commit, lockfiles);
    const head = await this.publishToAgent(workspace, options.signal);
    return {
      kind: "merged",
      theirs,
      head,
      regenerated: lockfiles,
    };
  }

  /** Keeps what the host's rebuild left in each lockfile: the push policy lets just that content through. */
  private async rememberRebuilt(
    workspace: Workspace,
    commit: string,
    files: readonly string[],
  ): Promise<void> {
    if (files.length === 0) return;
    const listed = await this.options.git.run(
      ["ls-tree", "-z", "--full-tree", commit, "--", ...files],
      { ...at(workspace), env: { GIT_LITERAL_PATHSPECS: "1" } },
    );
    const known = this.rebuilt.get(workspace) ?? new Map<string, string>();
    for (const entry of splitOutput(listed.stdout, "nul")) {
      const [, blob, file] = /^100\d+ blob ([0-9a-f]+)\t(.+)$/su.exec(entry) ?? [];
      if (blob !== undefined && file !== undefined) known.set(file, blob);
    }
    this.rebuilt.set(workspace, known);
  }

  private lockfileRule(file: string): LockfileRegeneration | undefined {
    const name = lower(file.slice(file.lastIndexOf("/") + 1));
    return this.options.lockfiles.find(
      ({ lockfile }) => name === lower(lockfile) || pathMatcher([lockfile])(file),
    );
  }

  /** The files both sides changed since they parted. */
  private async changedOnBoth(
    workspace: Workspace,
    ours: string,
    theirs: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const { git } = this.options;
    const local = at(workspace, signal);
    const forkPoint = await git.text(["merge-base", ours, theirs], local);
    const names = async (to: string): Promise<string[]> => {
      const range = ["diff", "--name-only", "--no-renames", "-z", forkPoint, to];
      return splitOutput((await git.run(range, local)).stdout, "nul");
    };
    const incoming = new Set(await names(theirs));
    return (await names(ours)).filter((file) => incoming.has(file));
  }

  async openConflict(
    workspace: Workspace,
    theirs: string,
    signal?: AbortSignal,
  ): Promise<OpenConflict> {
    const { git } = this.options;
    assertFullSha(theirs, "the commit to merge");
    await this.sync(workspace, signal);
    const local = at(workspace, signal);
    const ours = await git.text(["rev-parse", "--verify", "HEAD^{commit}"], local);
    const merged = await mergeTrees(git, local, { ours, theirs, attributesFrom: theirs });
    const { tree, conflictedPaths, account } = merged;
    const changed = await this.changedOnBoth(workspace, ours, theirs, signal);
    const lockfiles = [...new Set([...conflictedPaths, ...changed])].filter(
      (file) => this.lockfileRule(file) !== undefined,
    );
    // Without a conflicted path it is a lockfile that merged as text and could not be rebuilt.
    if (conflictedPaths.length + lockfiles.length === 0) {
      throw new Error("the two commits merge without a conflict");
    }
    const withoutCommand = lockfiles.filter(
      (file) => this.lockfileRule(file)?.command === undefined,
    );
    const merge: OpenMerge = { tree, ours, theirs, conflictedPaths, lockfiles };
    const conflicts = await readConflicts(git, local, merge);
    const paths = conflicts.map((file) => file.path);
    const origins = await conflictOrigins(git, local, merge, paths);
    const files = conflicts.map((file) => ({ ...file, ...origins.get(file.path) }));
    await this.rebuildIndex(workspace, ours, signal);
    // What is in the tree from here on is not the agent's work, and must not be taken for it.
    this.unfinished.add(workspace.gitDir);
    this.opened.set(workspace.gitDir, merge);
    await moveTree(git, inTree(workspace, signal), ours, tree);
    return { files, lockfiles, withoutCommand, account };
  }

  async concludeMerge(workspace: Workspace, options: MergeOptions = {}): Promise<ConcludeOutcome> {
    const { git, identity, log } = this.options;
    const { signal } = options;
    const merge = this.opened.get(workspace.gitDir);
    if (merge === undefined) throw new Error("no merge is open in this workspace");
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    // What the agent's repository says is not asked: its commits are no part of the result.
    const tip = await this.hostTip(workspace, { branch: null, sha: null }, signal);
    if (tip !== merge.ours) throw new WorkspaceTamperedError();
    const local = at(workspace, signal);
    const target = inTree(workspace, signal);

    // From an index the host just made: only the working tree is somebody else's.
    await this.rebuildIndex(workspace, merge.tree, signal);
    const staged = await stageTree(git, target);
    const { reasons: found, untouched } = await readSettlement(git, local, merge, staged.after);
    const nested: UnresolvedReason[] = staged.nested > 0 ? ["outside-conflict"] : [];
    const reasons = [...new Set([...found, ...nested])];
    // Asked first: a command is run only in a tree that is settled apart from the lockfiles.
    if (reasons.length > 0) return { kind: "unresolved", reasons };

    let settled: string = staged.after;
    if (merge.lockfiles.length > 0) {
      const rebuilt = await this.rebuildSettled(workspace, merge, staged.after, options);
      if (rebuilt === null) {
        log.event("workspace.lockfile.regenerate-failed", { thread: workspace.threadKey });
        return { kind: "unresolved", reasons: ["lockfile"] };
      }
      await moveTree(git, target, staged.after, rebuilt);
      settled = rebuilt;
    }
    const commit = await git.text(
      ["commit-tree", "-p", merge.ours, "-p", merge.theirs, "-m", SETTLED_MESSAGE, settled],
      { ...local, identity },
    );
    await git.run(["update-ref", `refs/heads/${workspace.branch}`, commit, merge.ours], local);
    this.opened.delete(workspace.gitDir);
    this.unfinished.delete(workspace.gitDir);
    await this.rememberRebuilt(workspace, commit, merge.lockfiles);
    const head = await this.publishToAgent(workspace, signal);
    const plain = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--text"];
    const range = ["--src-prefix=a/", "--dst-prefix=b/", merge.tree, settled];
    const diff = (await git.run(["diff", ...plain, ...range], local)).stdout;
    return { kind: "merged", head, diff, regenerated: merge.lockfiles, untouched };
  }

  /**
   * The settled tree of an open merge with its lockfiles rebuilt, or null.
   * Whatever the tree holds in their place goes first: a rebuild starts from
   * the incoming side's version, or from git's merge of one that did not
   * conflict.
   */
  private async rebuildSettled(
    workspace: Workspace,
    { tree, theirs, conflictedPaths, lockfiles }: OpenMerge,
    settled: string,
    options: MergeOptions,
  ): Promise<string | null> {
    const { git } = this.options;
    const local = at(workspace, options.signal);
    const index = this.scratchIndex(workspace);
    const start = await withScratch([index], async () => {
      const conflicted = lockfiles.filter((file) => conflictedPaths.includes(file));
      const clean = lockfiles.filter((file) => !conflictedPaths.includes(file));
      const own = await takeFiles(git, local, settled, { from: tree, files: clean, index });
      if (own === null) return null;
      return takeFiles(git, local, own, { from: theirs, files: conflicted, index });
    });
    if (start === null) return null;
    return this.rebuildLockfiles(workspace, { tree: start, theirs, lockfiles }, options);
  }

  /** `tree` with each lockfile as its command leaves it, one after the other; null when one has no result. */
  private async rebuildLockfiles(
    workspace: Workspace,
    merge: Pick<OpenMerge, "tree" | "theirs" | "lockfiles">,
    { regenerate, signal }: MergeOptions,
  ): Promise<string | null> {
    const { theirs } = merge;
    let { tree } = merge;
    for (const lockfile of merge.lockfiles) {
      const rule = this.lockfileRule(lockfile);
      if (regenerate === undefined || rule?.command === undefined) return null;
      const blob = await regenerate({ workspace, tree, theirs, lockfile, rule });
      signal?.throwIfAborted();
      if (blob === null) return null;
      const index = this.scratchIndex(workspace);
      const from = tree;
      tree = await withScratch([index], () =>
        putBlob(this.options.git, at(workspace, signal), from, { file: lockfile, blob, index }),
      );
    }
    return tree;
  }

  private scratchIndex(workspace: Workspace): string {
    return path.join(workspace.hostDir, "tmp", `merge-${randomBytes(6).toString("hex")}`);
  }

  async commitLeftovers(
    workspace: Workspace,
    message: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { git, identity, log } = this.options;
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const agent = await this.adoptAgentHead(workspace, signal);
    if (agent.sha === null || agent.branch !== workspace.branch) return false;
    const local = at(workspace, signal);
    // From an index the host just made: only the working tree is the agent's.
    await this.rebuildIndex(workspace, agent.sha, signal);
    const tree = inTree(workspace, signal);
    const staged = await stageTree(git, tree);
    // Only told, never judged by: a count git cannot give must not cost the work.
    const hidden = await countNewlyIgnored(git, tree, workspace.headSha).catch((error: unknown) => {
      if (error instanceof GitError) return "unknown";
      throw error;
    });
    // Said whether or not anything is left to commit: these files stay behind.
    if (hidden !== 0 || staged.nested + staged.movedSubmodules > 0) {
      log.event("workspace.leftovers.skipped", {
        thread: workspace.threadKey,
        ignored_by_new_rules: hidden,
        nested_repositories: staged.nested,
        moved_submodules: staged.movedSubmodules,
      });
    }
    if (staged.after === staged.before) return false;
    const commit = await git.text(["commit-tree", "-p", agent.sha, "-m", message, staged.after], {
      ...local,
      identity,
    });
    await git.run(["update-ref", "HEAD", commit, agent.sha], local);
    await this.publishToAgent(workspace, signal);
    return true;
  }

  async startOver(workspace: Workspace, signal?: AbortSignal): Promise<boolean> {
    const { git } = this.options;
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    // Nothing is taken from the agent's repository, whatever it says its head is.
    const nobody = { branch: null, sha: null };
    const open = this.opened.has(workspace.gitDir);
    const tip = await (open
      ? this.hostTip(workspace, nobody, signal)
      : this.verifiedHostHead(workspace, nobody, signal));
    const tree = await lstat(workspace.path).catch(() => null);
    if (tip !== workspace.headSha || tree?.isDirectory() !== true) return false;
    await this.rebuildIndex(workspace, tip, signal);
    if (!(await restoreTree(git, inTree(workspace, signal)))) return false;
    if (open) {
      this.opened.delete(workspace.gitDir);
      this.unfinished.delete(workspace.gitDir);
    }
    await this.publishToAgent(workspace, signal);
    return true;
  }

  async pendingDiff(workspace: Workspace, signal?: AbortSignal): Promise<string> {
    const head = await this.head(workspace, signal);
    return readHistory(this.options.git, at(workspace, signal), workspace.headSha, head);
  }

  async baseTip(
    workspace: Workspace,
    baseBranch: string,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string> {
    assertSafeBranchName(baseBranch, "the base branch");
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    return this.fetchVerified(workspace, `refs/heads/${baseBranch}`, auth, signal);
  }

  async contains(
    workspace: Workspace,
    head: string,
    sha: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    assertFullSha(head, "the head");
    const commit = await this.resolveCommit(workspace, sha, signal);
    if (commit === null) return false;
    return this.options.git.test(
      ["merge-base", "--is-ancestor", commit, head],
      at(workspace, signal),
    );
  }

  async hasFile(
    workspace: Workspace,
    sha: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const commit = await this.resolveCommit(workspace, sha, signal);
    if (commit === null) return false;
    const read = await this.options.git.run(["cat-file", "-t", `${commit}:${file}`], {
      ...at(workspace, signal),
      okExitCodes: [0, 1, 128],
    });
    return read.exitCode === 0 && read.stdout.trim() === "blob";
  }

  async fileMode(
    workspace: Workspace,
    sha: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!isTreePath(file) || !isCommitId(sha)) return null;
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    // A missing name exits 1. Exit 128 and every other failure throw: an unreadable commit is not a missing file.
    const read = await this.options.git.run(
      ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`],
      { ...at(workspace, signal), okExitCodes: [0, 1] },
    );
    if (read.exitCode !== 0) return null;
    const commit = read.stdout.trim();
    if (!isCommitId(commit)) return null;
    const listed = await this.options.git.run(
      ["ls-tree", "-z", "--full-tree", commit, "--", file],
      { ...at(workspace, signal), env: { GIT_LITERAL_PATHSPECS: "1" } },
    );
    return listedFileMode(listed.stdout, file);
  }

  async readFile(
    workspace: Workspace,
    sha: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<CommitFile> {
    if (!isTreePath(file) || !isCommitId(sha)) return { kind: "unreadable" };
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const where = at(workspace, signal);
    // Exit 1 is a missing commit. Exit 128 and every other failure throw.
    const read = await this.options.git.run(
      ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`],
      { ...where, okExitCodes: [0, 1] },
    );
    if (read.exitCode !== 0) return { kind: "unreadable" };
    const commit = read.stdout.trim();
    if (!isCommitId(commit)) return { kind: "unreadable" };
    const listed = await this.options.git.run(
      ["ls-tree", "-z", "--full-tree", commit, "--", file],
      { ...where, env: { GIT_LITERAL_PATHSPECS: "1" } },
    );
    const entry = listedBlob(listed.stdout, file);
    if (entry === null) return { kind: "absent" };
    if (!isRegularMode(entry.mode)) return { kind: "unreadable" };
    const size = Number(await this.options.git.text(["cat-file", "-s", entry.blob], where));
    if (!Number.isFinite(size) || size > BLOB_TEXT_LIMIT) return { kind: "unreadable" };
    const body = await this.options.git.run(["cat-file", "blob", entry.blob], where);
    if (body.stdoutBytes.includes(0)) return { kind: "unreadable" };
    if (Buffer.byteLength(body.stdout) !== body.stdoutBytes.length) return { kind: "unreadable" };
    return { kind: "text", text: body.stdout };
  }

  async blobOf(
    workspace: Workspace,
    sha: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const entry = await this.treeEntry(workspace, sha, file, signal);
    if (entry === null || !isRegularMode(entry.mode)) return null;
    return entry.blob;
  }

  /**
   * One tree entry of `file` in `sha`. Null when the path is unsafe, `sha`
   * names no commit, or the path is absent. The mode is the entry's own.
   * A failure of git itself throws.
   */
  private async treeEntry(
    workspace: Workspace,
    sha: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<{ readonly mode: string; readonly blob: string } | null> {
    if (!isTreePath(file) || !isCommitId(sha)) return null;
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const where = at(workspace, signal);
    const read = await this.options.git.run(
      ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`],
      { ...where, okExitCodes: [0, 1] },
    );
    if (read.exitCode !== 0) return null;
    const commit = read.stdout.trim();
    if (!isCommitId(commit)) return null;
    const listed = await this.options.git.run(
      ["ls-tree", "-z", "--full-tree", commit, "--", file],
      {
        ...where,
        env: { GIT_LITERAL_PATHSPECS: "1" },
      },
    );
    return listedBlob(listed.stdout, file);
  }

  async resolveCommit(
    workspace: Workspace,
    sha: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!isCommitId(sha)) return null;
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const read = await this.options.git.run(
      ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`],
      { ...at(workspace, signal), okExitCodes: [0, 1, 128] },
    );
    return read.exitCode === 0 ? read.stdout.trim() : null;
  }

  async checkPush(workspace: Workspace, check: PushCheck): Promise<PushOutcome> {
    const { signal } = check;
    const ready = await this.inspectPush(workspace, {
      ...{ host: check.host, remoteUrl: check.remoteUrl },
      ...(check.commit === undefined ? {} : { commit: check.commit }),
      ...(check.baseTip === undefined ? {} : { baseTip: check.baseTip }),
      expected: check.expectedRemoteHead ?? workspace.headSha,
      ...(check.mergedBase === undefined ? {} : { mergedBase: check.mergedBase }),
      ...(signal === undefined ? {} : { signal }),
    });
    if ("kind" in ready) return ready;
    return { kind: "shadowed", head: ready.newHead, files: ready.files.length };
  }

  /** What every push is judged by before the remote is contacted: the facts of a push that may go, or how it ended. */
  private async inspectPush(
    workspace: Workspace,
    request: {
      readonly host: CodeHost;
      readonly remoteUrl: string;
      readonly expected: string;
      readonly mergedBase?: string;
      readonly commit?: string;
      readonly baseTip?: () => Promise<string>;
      readonly signal?: AbortSignal;
    },
  ): Promise<PushFacts | PushOutcome> {
    const { git, pushPolicy } = this.options;
    const local = at(workspace, request.signal);
    const { host, expected } = request;
    const { repo } = workspace;
    // Refused before any work: writes are off, or the host is not the guarded one.
    assertWritable(host, repo, PUSH_OP);
    assertPlainRemote(request.remoteUrl, repo.slug);
    assertFullSha(expected, "the expected remote head");
    if (request.mergedBase !== undefined) assertFullSha(request.mergedBase, "the merged base");
    const refuse = (violations: PushViolation[]) => this.refusePush(workspace, violations);
    // Before any git call: a host git directory that changed is not used at all.
    if ((await sealGitDir(workspace.gitDir)) !== workspace.gitDirSeal) {
      return refuse([
        {
          rule: "git-dir-changed",
          action: "refuse",
          detail: "the host git directory changed during the run",
        },
      ]);
    }
    let agent: AgentHead;
    try {
      agent = await this.adoptAgentHead(workspace, request.signal);
    } catch (error) {
      if (!(error instanceof WorkspaceTamperedError)) throw error;
      return refuse([
        {
          rule: "git-dir-changed",
          action: "refuse",
          detail: "a ref in the host git directory is not where the host put it",
        },
      ]);
    }
    if (agent.sha === null) {
      return refuse([
        {
          rule: "unreadable-head",
          action: "refuse",
          detail: "the commit the agent left could not be read and verified",
        },
      ]);
    }
    if (request.commit !== undefined && agent.sha !== request.commit) {
      return refuse([
        {
          rule: "commit-changed",
          action: "refuse",
          detail: "the head is not the commit that was checked",
        },
      ]);
    }
    let { baseTip } = request;
    let merge: MergedPair | undefined;
    if (request.mergedBase !== undefined && agent.sha !== expected) {
      const parents = await git.text(["rev-list", "--parents", "-n", "1", agent.sha], local);
      if (parents !== [agent.sha, expected, request.mergedBase].join(" ")) {
        return refuse([
          {
            rule: "history-rewritten",
            action: "refuse",
            detail: "the commit is not the one merge of the base branch that was asked for",
          },
        ]);
      }
      const { mergedBase } = request;
      baseTip = () => Promise.resolve(mergedBase);
      merge = { ours: expected, theirs: mergedBase };
    }
    const rebuilt = this.rebuilt.get(workspace);
    const facts = await readPushFacts(git, {
      ...local,
      ...(merge === undefined ? {} : { merge }),
      ...(rebuilt === undefined ? {} : { rebuilt }),
      expectedBranch: workspace.branch,
      branch: agent.branch,
      startHead: workspace.headSha,
      remoteHead: expected,
      newHead: agent.sha,
      isTest: pathMatcher(pushPolicy.testPaths),
      support: pushPolicy.harnessPaths.length > 0,
      ...(baseTip === undefined ? {} : { baseTip }),
    });
    if (facts.newHead === expected) return { kind: "nothing-to-push", head: expected };
    const violations = evaluatePushPolicy(facts, pushPolicy);
    if (violations.length > 0) return refuse(violations);
    // Every object about to leave the host is read and its id recomputed.
    const verified = await git.run(
      ["rev-list", "--objects", "--verify-objects", "--quiet", facts.newHead, "--not", expected],
      { ...local, okExitCodes: [0, 1, 128] },
    );
    if (verified.exitCode !== 0) {
      return refuse([
        {
          rule: "unreadable-head",
          action: "refuse",
          detail: "an object to be pushed is missing or does not match its id",
        },
      ]);
    }
    return facts;
  }

  private refusePush(
    workspace: Workspace,
    violations: PushViolation[],
  ): Extract<PushOutcome, { readonly kind: "refused" }> {
    this.options.log.event("workspace.push.refused", {
      thread: workspace.threadKey,
      rules: [...new Set(violations.map((violation) => violation.rule))],
    });
    return { kind: "refused", violations };
  }

  async push(workspace: Workspace, request: PushRequest): Promise<PushOutcome> {
    const { git, log } = this.options;
    const local = at(workspace, request.signal);
    const { host, signal } = request;
    const { repo } = workspace;
    const expected = request.expectedRemoteHead ?? workspace.headSha;
    const facts = await this.inspectPush(workspace, {
      ...{ host, expected, remoteUrl: request.auth.url },
      ...(request.mergedBase === undefined ? {} : { mergedBase: request.mergedBase }),
      ...(request.commit === undefined ? {} : { commit: request.commit }),
      ...(request.baseTip === undefined ? {} : { baseTip: request.baseTip }),
      ...(signal === undefined ? {} : { signal }),
    });
    if ("kind" in facts) return facts;

    // In shadow the remote is not contacted at all: the credential is a stand-in.
    if (writeModeOf(host, repo) === "live") {
      assertPushCredential(request.auth, repo);
      // Check, then act: the branch must not be the default one by now, and
      // the remote must still be where the run believes it is.
      const listed = await git.run(remoteBranchArgs(request.auth.url, workspace.branch), {
        ...local,
        ...{ auth: request.auth, transfer: true },
      });
      const before = readRemoteBranch(splitOutput(listed.stdout, "line"), workspace.branch);
      if (before.refusal !== null) return this.refusePush(workspace, [before.refusal]);
      if (before.head !== expected) return { kind: "head-moved", remoteHead: before.head };
    }
    const target = `refs/heads/${workspace.branch}`;
    try {
      // The mode is decided again here, immediately before the push is sent.
      const sent = await sendWhenLive(
        host,
        repo,
        {
          op: PUSH_OP,
          target: `${repo.slug}@${workspace.branch}`,
          detail: { head: facts.newHead, expectedRemoteHead: expected, files: facts.files.length },
        },
        async () => {
          assertPushCredential(request.auth, repo);
          // A plain push: no force flag of any kind, so the remote can only move forward.
          await git.run(
            [
              "push",
              "--no-verify",
              "--atomic",
              "--",
              request.auth.url,
              `${facts.newHead}:${target}`,
            ],
            { ...local, auth: request.auth, transfer: true },
          );
        },
      );
      if (!sent.sent) {
        return { kind: "shadowed", head: facts.newHead, files: facts.files.length };
      }
    } catch (error) {
      // A refusal was thrown before anything was sent: there is no outcome to look up.
      if (error instanceof WriteRefusedError || isLeaseNotHeld(error)) throw error;
      // A push that failed or was aborted after it was sent has an unknown
      // outcome. Read the remote, without the aborted signal; never guess.
      let after: string | null;
      try {
        after = await this.remoteHead(workspace, request.auth);
      } catch {
        throw new PushOutcomeUnknownError(facts.newHead, { cause: error });
      }
      if (after === expected) {
        const because = error instanceof GitError ? remoteRefusal(error.stderr) : null;
        if (because === null) throw error;
        return { kind: "remote-refused", because };
      }
      if (after !== facts.newHead) return { kind: "head-moved", remoteHead: after };
    }
    const confirmed = await this.remoteHead(workspace, request.auth);
    if (confirmed !== facts.newHead) return { kind: "head-moved", remoteHead: confirmed };
    log.event("workspace.pushed", { thread: workspace.threadKey, head: facts.newHead });
    // How often this happens says whether the check for lost base changes misses too much.
    const { settledByHand, goneFromBranch } = facts.mergedBase;
    if (settledByHand > 0) {
      log.event("workspace.pushed.settled-by-hand", {
        ...{ thread: workspace.threadKey, head: facts.newHead, files: settledByHand },
        // A file that was moved and rewritten looks like a deleted one: only its name tells them apart.
        ...{ gone: goneFromBranch.length, gone_paths: goneFromBranch.slice(0, MAX_LOGGED_PATHS) },
      });
    }
    return { kind: "pushed", head: facts.newHead, files: facts.files.length };
  }

  async pushNewBranch(
    workspace: Workspace,
    request: PushNewBranchRequest,
  ): Promise<PushNewBranchOutcome> {
    if (!request.branch.startsWith("hail/"))
      throw new TypeError("a new branch of the host begins with hail/");
    assertSafeBranchName(request.branch, "the new branch name");
    assertFullSha(request.base, "the base");
    assertFullSha(request.commit, "the commit");
    const { git, log } = this.options;
    const { host, signal, auth, branch, base, commit } = request;
    const { repo } = workspace;
    const facts = await this.inspectPush(workspace, {
      host,
      remoteUrl: auth.url,
      expected: base,
      commit,
      baseTip: request.baseTip,
      ...(signal === undefined ? {} : { signal }),
    });
    if ("kind" in facts) {
      if (facts.kind === "refused") return facts;
      throw new TypeError("a new branch needs a commit of its own");
    }

    if (writeModeOf(host, repo) === "live") {
      assertPushCredential(auth, repo);
      const listed = await git.run(remoteBranchArgs(auth.url, branch), {
        ...at(workspace, signal),
        auth,
        transfer: true,
      });
      const before = readRemoteBranch(splitOutput(listed.stdout, "line"), branch);
      if (before.refusal !== null) return this.refusePush(workspace, [before.refusal]);
      if (before.head !== null) {
        return before.head === commit
          ? { kind: "already", head: before.head }
          : { kind: "branch-taken", head: before.head };
      }
    }

    try {
      const sent = await sendWhenLive(
        host,
        repo,
        {
          op: PUSH_OP,
          target: `${repo.slug}@${branch}`,
          detail: { head: facts.newHead, files: facts.files.length },
        },
        async () => {
          assertPushCredential(auth, repo);
          const target = `refs/heads/${branch}`;
          // The empty value says that the branch must not exist. So this can only create, also when
          // somebody else made it since the look above; a plain push would move theirs forward.
          const absent = `--force-with-lease=${target}:`;
          await git.run(
            ["push", "--no-verify", "--atomic", absent, "--", auth.url, `${commit}:${target}`],
            { ...at(workspace, signal), auth, transfer: true },
          );
        },
      );
      if (!sent.sent) return { kind: "shadowed", head: commit, files: facts.files.length };
    } catch (error) {
      if (error instanceof WriteRefusedError || isLeaseNotHeld(error)) throw error;
      let after: string | null;
      try {
        after = await this.remoteHeadOf(workspace, auth, branch);
      } catch {
        throw new PushOutcomeUnknownError(commit, { cause: error });
      }
      if (after === commit) {
        log.event("workspace.pushed", { thread: workspace.threadKey, head: commit });
        return { kind: "pushed", head: commit, files: facts.files.length };
      }
      if (after !== null) return { kind: "branch-taken", head: after };
      const because = error instanceof GitError ? remoteRefusal(error.stderr) : null;
      if (because !== null) return { kind: "remote-refused", because };
      throw error;
    }
    let confirmed: string | null;
    try {
      confirmed = await this.remoteHeadOf(workspace, auth, branch);
    } catch (error) {
      throw new PushOutcomeUnknownError(commit, { cause: error });
    }
    if (confirmed === commit) {
      log.event("workspace.pushed", { thread: workspace.threadKey, head: commit });
      return { kind: "pushed", head: commit, files: facts.files.length };
    }
    if (confirmed !== null) return { kind: "branch-taken", head: confirmed };
    throw new PushOutcomeUnknownError(commit);
  }

  private async remoteHeadOf(
    workspace: Workspace,
    auth: GitAuth,
    branch: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const listed = await this.options.git.run(
      ["ls-remote", "--", auth.url, `refs/heads/${branch}`],
      { ...at(workspace, signal), auth, transfer: true },
    );
    // The remote also lists refs that only end in this name.
    return readRemoteBranch(splitOutput(listed.stdout, "line"), branch).head;
  }
}

/** The name a push carries in `effect.would` and `effect.refused`. */
export const PUSH_OP = "git.push";

/**
 * A push is sent only with the credential the write guard itself issued for
 * this repository while it was live. No credential, a fetch credential, a
 * copy of an issued one, a hand-made object and shadow mode's stand-in are
 * all refused: whatever is not in the guard's own registry does not push.
 */
function assertPushCredential(auth: PushAuth, repo: RepoRef): void {
  // Read as unknown: the type says a push credential, a caller's cast may say otherwise.
  const credentials: unknown = auth.credentials;
  if (credentials === undefined || credentials === null) {
    throw new WriteRefusedError(PUSH_OP, repo.slug, "a push needs an issued push credential");
  }
  if (!isIssuedPushCredential(credentials, repo)) {
    throw new WriteRefusedError(
      PUSH_OP,
      repo.slug,
      "the credential was not issued for pushing to this repository by the write guard",
    );
  }
}

/**
 * A remote that names its own credentials is refused in every mode: they
 * would authenticate a push the guard never released a credential for. That
 * covers userinfo in a URL of any scheme and the `user@host:path` form.
 */
function assertPlainRemote(remote: string, slug: string): void {
  let carries = /^[^/\\@:]+@[^/\\:]+:/u.test(remote);
  try {
    const url = new URL(remote);
    carries ||= url.username !== "" || url.password !== "";
  } catch {
    // Not a URL: a local path, or the scp-like form tested above.
  }
  if (carries) {
    throw new WriteRefusedError(PUSH_OP, slug, "the remote URL carries credentials of its own");
  }
}

/**
 * Whether `text` is a path inside a commit. The same rule as the checkout's
 * path check. Anything else is never passed to git.
 */
function isTreePath(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (text === "" || /[\u0000-\u001f\u007f\\:]/u.test(text)) return false;
  return text.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** A file larger than this is not read as text. The same cap as a base-change blob. */
const BLOB_TEXT_LIMIT = 1024 * 1024;

function isRegularMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

/**
 * The mode git prints for `file` in `ls-tree -z` output, or null when that
 * path is absent. The mode is the entry's own, so a symlink stays `120000`
 * and is not followed.
 */
export function listedFileMode(stdout: string, file: string): string | null {
  return listedBlob(stdout, file)?.mode ?? null;
}

/** The mode and blob `ls-tree -z` prints for `file`, or null when that path is absent. */
function listedBlob(
  stdout: string,
  file: string,
): { readonly mode: string; readonly blob: string } | null {
  for (const entry of splitOutput(stdout, "nul")) {
    const match = /^(\d{6}) (?:blob|tree|commit) ([0-9a-f]+)\t(.*)$/su.exec(entry);
    const mode = match?.[1];
    const blob = match?.[2];
    if (mode === undefined || blob === undefined || match?.[3] !== file) continue;
    return { mode, blob };
  }
  return null;
}

/** Options that make a git call use the host's git directory and never discover one. */
function at(
  workspace: Workspace,
  signal?: AbortSignal,
): { cwd: string; gitDir: string; signal?: AbortSignal } {
  const base = { cwd: workspace.hostDir, gitDir: workspace.gitDir };
  return signal === undefined ? base : { ...base, signal };
}

/** The same, for the few commands that read or write the working tree. */
function inTree(workspace: Workspace, signal?: AbortSignal) {
  return { ...at(workspace, signal), workTree: workspace.path };
}
