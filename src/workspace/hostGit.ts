import { randomBytes } from "node:crypto";
import { lstat, readFile, rename, rm } from "node:fs/promises";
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
import type { AgentHead } from "./agentRepo.js";
import {
  assertSealed,
  readAgentHead,
  sealGitDir,
  WorkspaceTamperedError,
  writeAgentRepo,
} from "./agentRepo.js";
import { countMarkerLines, holdsMarkers } from "./conflict.js";
import type { CommitIdentity, GitAuth, GitRunner } from "./git.js";
import { GitError, splitOutput } from "./git.js";
import { pathMatcher } from "./glob.js";
import { readHistory } from "./history.js";
import { readPushFacts } from "./inspect.js";
import type { PushFacts, PushPolicy, PushViolation } from "./policy.js";
import { evaluatePushPolicy } from "./policy.js";
import { assertFullSha, assertSafeBranchName } from "./refs.js";
import type {
  ConcludeOutcome,
  ConflictedFile,
  HostGit,
  LockfileRegeneration,
  RegenerateLockfile,
  MergeOptions,
  MergeOutcome,
  MergePrediction,
  OpenConflict,
  PushAuth,
  PushCheck,
  PushOutcome,
  PushRequest,
  UnresolvedReason,
  Workspace,
} from "./types.js";
import { PushOutcomeUnknownError } from "./types.js";

/** Fetched commits land under this prefix in a ref that lives for one call. */
const TEMP_REFS = "refs/hail/tmp";

/** A merge of two commits that git could not finish. */
interface ConflictedMerge {
  /** Git's own merge, with markers in the conflicted files. */
  readonly tree: string;
  readonly ours: string;
  readonly theirs: string;
  readonly conflictedPaths: readonly string[];
}

/** The message of a merge commit the host makes after a conflict was resolved. Fixed: no agent text in it. */
const RESOLVED_MESSAGE = "Merge the base branch and resolve its conflicts";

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

/** What the rebuild of one lockfile is asked for with; null when its rule has no command. */
function rebuildJob(
  workspace: Workspace,
  lockfile: string,
  theirs: string,
  { command, timeoutMs }: LockfileRegeneration,
): Parameters<RegenerateLockfile>[0] | null {
  if (command === undefined) return null;
  return {
    workspace,
    lockfile,
    command,
    theirs,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

/** The host's own git operations on a workspace: merge, predict, inspect, push. */
export class GitHost implements HostGit {
  private readonly options: GitHostOptions;
  /**
   * The commit this host last put each workspace branch on, by git
   * directory. It is what the branch must still point at the next time the
   * host looks; a workspace not seen yet must be at the head it was made at.
   */
  private readonly placed = new Map<string, string>();

  constructor(options: GitHostOptions) {
    this.options = options;
  }

  async adopt(workspace: Workspace, signal?: AbortSignal): Promise<string | null> {
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    return (await this.adoptAgentHead(workspace, signal)).sha;
  }

  /**
   * Reads the agent repository's head as data and, when it is a commit the
   * host does not have yet, copies the new objects into the host's git
   * directory. The agent's object store is only ever read as an object
   * source: git is never run inside the agent's repository, and the copied
   * pack is re-indexed with strict checks before the host relies on it.
   */
  private async adoptAgentHead(workspace: Workspace, signal?: AbortSignal): Promise<AgentHead> {
    const { git } = this.options;
    const local = at(workspace, signal);
    const agent = await readAgentHead(workspace.path);
    const hostHead = await this.verifiedHostHead(workspace, agent, signal);
    if (agent.sha === null || agent.sha === hostHead) return agent;
    const unreadable: AgentHead = { branch: agent.branch, sha: null };
    const answers = { ...local, okExitCodes: [0, 1, 128] };
    const known = await git.run(["cat-file", "-e", `${agent.sha}^{commit}`], answers);
    if (known.exitCode !== 0) {
      const base = path.join(workspace.hostDir, "tmp", `import-${randomBytes(6).toString("hex")}`);
      let packName = "";
      try {
        const packed = await git.run(["pack-objects", "--revs", "--quiet", base], {
          ...answers,
          env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(workspace.path, ".git", "objects") },
          stdin: `${agent.sha}\n^${hostHead}\n`,
        });
        const name = packed.stdout.trim();
        if (packed.exitCode !== 0 || !/^[0-9a-f]{40,64}$/u.test(name)) return unreadable;
        packName = name;
        const pack = `${base}-${packName}.pack`;
        await rm(`${base}-${packName}.idx`, { force: true });
        // Re-index from the raw pack: every object's id is recomputed and checked.
        const indexed = await git.run(["index-pack", "--strict", pack], answers);
        if (indexed.exitCode !== 0) return unreadable;
        const target = path.join(workspace.gitDir, "objects", "pack", `pack-${packName}`);
        await rename(pack, `${target}.pack`);
        await rename(`${base}-${packName}.idx`, `${target}.idx`);
      } finally {
        if (packName !== "") {
          await rm(`${base}-${packName}.pack`, { force: true }).catch(() => undefined);
          await rm(`${base}-${packName}.idx`, { force: true }).catch(() => undefined);
        }
      }
      // Everything the new commits need must now be present without the agent's store.
      const connected = await git.run(
        ["rev-list", "--objects", "--quiet", agent.sha, "--not", hostHead],
        answers,
      );
      if (connected.exitCode !== 0) return unreadable;
    }
    if (agent.branch === workspace.branch) {
      // Move the host's branch and index to the agent's commit; the working tree already has it.
      // The index is made anew, not updated: one found there is not trusted.
      await rm(path.join(workspace.gitDir, "index"), { force: true });
      await git.run(["reset", "--quiet", agent.sha], local);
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
    const headFile = path.join(workspace.gitDir, "HEAD");
    const info = await lstat(headFile).catch(() => null);
    const text = info?.isFile() === true ? await readFile(headFile, "utf8") : "";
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

  async remoteHead(
    workspace: Workspace,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string | null> {
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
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
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    return this.fetchVerified(workspace, `refs/heads/${branch}`, auth, signal);
  }

  async predictMerge(
    workspace: Workspace,
    ours: string,
    theirs: string,
    signal?: AbortSignal,
  ): Promise<MergePrediction> {
    assertFullSha(ours, "ours");
    assertFullSha(theirs, "theirs");
    await this.sync(workspace, signal);
    const { tree, conflictedPaths } = await this.autoMerge(workspace, ours, theirs, signal);
    return conflictedPaths === null ? { clean: true, tree } : { clean: false, conflictedPaths };
  }

  /**
   * Git's own merge of two commits, in memory: the tree, in which a
   * conflicted file holds both sides between conflict markers, and the
   * conflicted paths, or null when the merge is clean.
   */
  private async autoMerge(
    workspace: Workspace,
    ours: string,
    theirs: string,
    signal?: AbortSignal,
  ): Promise<{ readonly tree: string; readonly conflictedPaths: readonly string[] | null }> {
    const result = await this.options.git.run(
      ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs],
      { ...at(workspace, signal), okExitCodes: [0, 1] },
    );
    const [tree = "", ...conflicted] = splitOutput(result.stdout, "nul");
    return { tree, conflictedPaths: result.exitCode === 0 ? null : [...new Set(conflicted)] };
  }

  async mergeBase(
    workspace: Workspace,
    baseBranch: string,
    auth: GitAuth,
    options: MergeOptions = {},
  ): Promise<MergeOutcome> {
    assertSafeBranchName(baseBranch, "the base branch");
    return this.fetchAndMerge(workspace, `refs/heads/${baseBranch}`, auth, options);
  }

  async mergeRemoteHead(
    workspace: Workspace,
    auth: GitAuth,
    options: MergeOptions = {},
  ): Promise<MergeOutcome> {
    return this.fetchAndMerge(workspace, `refs/heads/${workspace.branch}`, auth, options);
  }

  private async fetchAndMerge(
    workspace: Workspace,
    source: string,
    auth: GitAuth,
    options: MergeOptions,
  ): Promise<MergeOutcome> {
    await this.sync(workspace, options.signal);
    const theirs = await this.fetchVerified(workspace, source, auth, options.signal);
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
    const ours = await git.text(["rev-parse", "--verify", "HEAD^{commit}"], local);
    await this.rebuildIndex(workspace, ours, options.signal);
    if (await git.test(["merge-base", "--is-ancestor", theirs, "HEAD"], local)) {
      return { kind: "up-to-date", theirs };
    }
    const forkPoint = await git.text(["merge-base", "HEAD", theirs], local);
    const names = async (to: string): Promise<string[]> =>
      splitOutput(
        // Without deletions: what both sides deleted needs no rebuild.
        (
          await git.run(
            ["diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", forkPoint, to],
            local,
          )
        ).stdout,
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

    const { regenerate } = options;
    const commandFor = (file: string) =>
      regenerate === undefined ? undefined : this.lockfileRule(file)?.command;
    const realConflicts = conflicted.filter((file) => this.lockfileRule(file) === undefined);
    if (conflicted.some((file) => commandFor(file) === undefined)) {
      await abort();
      return {
        kind: "conflict",
        theirs,
        conflictedPaths: conflicted,
        lockfilesOnly: realConflicts.length === 0,
      };
    }
    // A lockfile both sides changed is rebuilt even when its text merged
    // cleanly. With nobody to rebuild it, the merge stays as git made it.
    const toRegenerate = [...new Set([...conflicted, ...bothSides])].filter(
      (file) => commandFor(file) !== undefined,
    );
    for (const file of toRegenerate) {
      const rule = this.lockfileRule(file);
      if (rule === undefined || regenerate === undefined) continue;
      if (conflicted.includes(file)) {
        // A conflicted file holds conflict markers. Start the rebuild from
        // the incoming side's version instead (in a merge, `--theirs` is
        // the commit being merged in). A file that merged cleanly is left
        // as git merged it. When the incoming side deleted the file there
        // is no such version: that is a real conflict, not a regeneration.
        const taken = await git.run(["checkout", "--theirs", "--", file], {
          ...local,
          okExitCodes: [0, 1],
        });
        if (taken.exitCode !== 0) {
          await abort();
          return { kind: "conflict", theirs, conflictedPaths: conflicted, lockfilesOnly: false };
        }
      }
      const job = rebuildJob(workspace, file, theirs, rule);
      if (job === null || !(await regenerate(job))) {
        await abort();
        log.event("workspace.lockfile.regenerate-failed", { thread: workspace.threadKey });
        const conflictedPaths = conflicted.includes(file) ? conflicted : [...conflicted, file];
        return { kind: "conflict", theirs, conflictedPaths, lockfilesOnly: true };
      }
      await git.run(["add", "--", file], local);
    }
    await git.run(["commit", "--no-edit", "--no-verify", "--quiet"], { ...local, identity });
    const head = await this.publishToAgent(workspace, options.signal);
    return { kind: "merged", theirs, head, regenerated: toRegenerate };
  }

  async openConflict(
    workspace: Workspace,
    theirs: string,
    signal?: AbortSignal,
  ): Promise<OpenConflict> {
    assertFullSha(theirs, "theirs");
    await this.sync(workspace, signal);
    const local = at(workspace, signal);
    const ours = await this.options.git.text(["rev-parse", "--verify", "HEAD^{commit}"], local);
    const { tree, conflictedPaths: conflicts } = await this.autoMerge(
      ...[workspace, ours, theirs, signal],
    );
    const conflictedPaths = conflicts ?? [];
    const merge = { tree, ours, theirs, conflictedPaths };
    const lockfiles = await this.lockfilesToRebuild(workspace, merge, signal);
    // A lockfile that both sides changed and that could not be rebuilt is one, even if its text merges.
    if (conflicts === null && lockfiles.length === 0) {
      throw new Error("the two commits merge without a conflict");
    }
    await this.rebuildIndex(workspace, ours, signal);
    await this.options.git.run(["read-tree", "--reset", "-u", tree], local);
    const told = await this.options.git.run(
      ["merge-tree", "--write-tree", "--name-only", "--messages", ours, theirs],
      { ...local, okExitCodes: [0, 1] },
    );
    const files: ConflictedFile[] = [];
    const originOf = await this.conflictOrigins(workspace, merge, signal);
    for (const file of conflictedPaths) {
      if (lockfiles.includes(file)) continue;
      const text = await this.conflictText(workspace, merge, file, signal);
      files.push({ path: file, text, ...(await originOf(file)) });
    }
    // The tree and the paths come first, then an empty line, then what git has to say.
    const messages = told.stdout.replace(/^[\s\S]*?\r?\n\r?\n/u, "").trim();
    const regenerates = lockfiles.every((file) => this.lockfileRule(file)?.command !== undefined);
    return { files, lockfiles, regenerates, messages };
  }

  async concludeMerge(
    workspace: Workspace,
    theirs: string,
    options: MergeOptions = {},
  ): Promise<ConcludeOutcome> {
    const { git, identity } = this.options;
    const { signal } = options;
    assertFullSha(theirs, "theirs");
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const local = at(workspace, signal);
    // The commit the host left the branch on. What the agent's repository says is not asked.
    const ours = await this.verifiedHostHead(workspace, { branch: null, sha: null }, signal);
    const { tree, conflictedPaths } = await this.autoMerge(workspace, ours, theirs, signal);
    if (conflictedPaths === null) throw new Error("the two commits merge without a conflict");
    const reasons = new Set<UnresolvedReason>();

    const regenerated: string[] = [];
    const merge = { tree, ours, theirs, conflictedPaths };
    const lockfiles = await this.lockfilesToRebuild(workspace, merge, signal);
    for (const file of lockfiles) {
      const rule = this.lockfileRule(file);
      if (rule === undefined) continue;
      // Rebuilt from the base's version: the merged one holds markers.
      const taken = await git.run(
        ["restore", `--source=${theirs}`, "--worktree", "--", `:(top,literal)${file}`],
        {
          ...local,
          okExitCodes: [0, 1],
        },
      );
      const job = taken.exitCode === 0 ? rebuildJob(workspace, file, theirs, rule) : null;
      const ok = job !== null && (await options.regenerate?.(job)) === true;
      if (ok) regenerated.push(file);
      else reasons.add("lockfile");
    }
    // From an index the host just made: only the working tree is somebody else's.
    await this.rebuildIndex(workspace, tree, signal);
    await git.run(["add", "--all"], local);
    const resolved = await git.text(["write-tree"], local);
    const flags = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];
    const changed = await git.run(["diff", ...flags, "--name-only", "-z", tree, resolved], local);
    const allowed = new Set([...conflictedPaths, ...lockfiles]);
    if (splitOutput(changed.stdout, "nul").some((file) => !allowed.has(file))) {
      reasons.add("outside-conflict");
    }
    const pair = { ours, theirs };
    for (const file of conflictedPaths) {
      if (lockfiles.includes(file)) continue;
      const merged = await this.conflictText(workspace, merge, file, signal);
      const text = await this.textAt(workspace, resolved, file, signal);
      if (merged === null || text === null) {
        // Markers cannot be looked for, so nothing proves that somebody chose a side.
        reasons.add("not-text");
        continue;
      }
      // The conflict was settled by deleting the file.
      if (text === undefined) continue;
      const read = async (from: string): Promise<string> =>
        (await this.textAt(workspace, from, file, signal)) ?? "";
      const sides = [await read(ours), await read(theirs)];
      if (holdsMarkers(text, { merged, sides }, pair)) reasons.add("markers-left");
    }
    if (reasons.size > 0) return { kind: "unresolved", reasons: [...reasons] };

    const commit = await git.text(
      ["commit-tree", resolved, "-p", ours, "-p", theirs, "-m", RESOLVED_MESSAGE],
      { ...local, identity },
    );
    await git.run(["update-ref", `refs/heads/${workspace.branch}`, commit, ours], local);
    const head = await this.publishToAgent(workspace, signal);
    const patch = ["--text", "--src-prefix=a/", "--dst-prefix=b/"];
    const diff = (await git.run(["diff", ...flags, ...patch, tree, resolved], local)).stdout;
    return { kind: "merged", head, diff, regenerated };
  }

  private lockfileRule(file: string): LockfileRegeneration | undefined {
    return this.options.lockfiles.find((rule) => pathMatcher([rule.lockfile])(file));
  }

  /** The lockfiles of a conflicted merge that a command must rebuild; see {@link OpenConflict}. */
  private async lockfilesToRebuild(
    workspace: Workspace,
    { ours, theirs, conflictedPaths }: ConflictedMerge,
    signal?: AbortSignal,
  ): Promise<string[]> {
    if (this.options.lockfiles.length === 0) return [];
    const local = at(workspace, signal);
    /** What `side` changed since the two parted, without what it deleted. */
    const changedBy = async (side: string, other: string): Promise<string[]> => {
      const range = ["--no-renames", "--name-only", "--diff-filter=d", "-z", `${other}...${side}`];
      return splitOutput((await this.options.git.run(["diff", ...range], local)).stdout, "nul");
    };
    const inBase = new Set(await changedBy(theirs, ours));
    const both = (await changedBy(ours, theirs)).filter((file) => inBase.has(file));
    return [
      ...conflictedPaths.filter((file) => this.lockfileRule(file) !== undefined),
      // Merged by git: worth a rebuild where there is a command, and no reason to ask a person.
      ...both.filter(
        (file) => !conflictedPaths.includes(file) && this.lockfileRule(file)?.command !== undefined,
      ),
    ];
  }

  /**
   * Where a conflicted file comes from: its name before a rename, by git's own
   * rename detection from the fork point to each side, and the newest commit
   * on the base branch's own line that touched it. That commit only helps to
   * name a pull request, so a search that fails leaves it out; a cancelled job
   * still ends.
   */
  private async conflictOrigins(
    workspace: Workspace,
    { ours, theirs }: Pick<ConflictedMerge, "ours" | "theirs">,
    signal?: AbortSignal,
  ): Promise<(file: string) => Promise<Pick<ConflictedFile, "renamedFrom" | "broughtBy">>> {
    const { git } = this.options;
    const local = at(workspace, signal);
    const forked = await git.run(["merge-base", ours, theirs], { ...local, okExitCodes: [0, 1] });
    const fork = forked.stdout.trim();
    if (fork === "") return () => Promise.resolve({});
    /** New name to old name. */
    const renames = async (side: string): Promise<ReadonlyMap<string, string>> => {
      const flags = ["--no-ext-diff", "--find-renames", "--diff-filter=R", "--name-status", "-z"];
      const listed = await git.run(["diff", ...flags, fork, side], local);
      const fields = splitOutput(listed.stdout, "nul");
      const found = new Map<string, string>();
      for (let i = 0; i + 2 < fields.length; i += 3) {
        found.set(fields[i + 2] ?? "", fields[i + 1] ?? "");
      }
      return found;
    };
    const [byUs, byThem] = [await renames(ours), await renames(theirs)];
    return async (file) => {
      const renamedFrom = byUs.get(file) ?? byThem.get(file);
      const before = renamedFrom ?? file;
      const names = new Set([file, before]);
      for (const [to, from] of byThem) if (from === before) names.add(to);
      const paths = [...names].map((name) => `:(top,literal)${name}`);
      const range = `${fork}..${theirs}`;
      const newest = await git
        .text(["log", "-1", "--first-parent", "--format=%H", range, "--", ...paths], local)
        .catch((error: unknown) => {
          if (signal?.aborted === true) throw error;
          return "";
        });
      return {
        ...(renamedFrom === undefined ? {} : { renamedFrom }),
        ...(newest === "" ? {} : { broughtBy: newest }),
      };
    };
  }

  /** A conflicted file as git merged it; null unless it is there and it and both sides are text. */
  private async conflictText(
    workspace: Workspace,
    { tree, ours, theirs }: ConflictedMerge,
    file: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    for (const side of [ours, theirs]) {
      if ((await this.textAt(workspace, side, file, signal)) === null) return null;
    }
    return (await this.textAt(workspace, tree, file, signal)) ?? null;
  }

  /** A regular text file of a commit or a tree; null when it is binary, a link or a submodule, undefined when absent. */
  private async textAt(
    workspace: Workspace,
    source: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<string | null | undefined> {
    const { git } = this.options;
    const local = at(workspace, signal);
    const listed = await git.run(["ls-tree", "-z", "--full-tree", source, "--", file], local);
    if (listed.stdout === "") return undefined;
    const [mode = "", kind = "", blob = ""] = listed.stdout.split(/\s/u);
    if (kind !== "blob" || mode === "120000") return null;
    const { stdoutBytes } = await git.run(["cat-file", "blob", blob], local);
    return stdoutBytes.includes(0) ? null : stdoutBytes.toString("utf8");
  }

  async commitLeftovers(
    workspace: Workspace,
    message: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { git, identity } = this.options;
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const agent = await this.adoptAgentHead(workspace, signal);
    if (agent.sha === null || agent.branch !== workspace.branch) return false;
    const local = at(workspace, signal);
    // From an index the host just made: only the working tree is the agent's.
    await this.rebuildIndex(workspace, agent.sha, signal);
    await git.run(["add", "--all"], local);
    if (await git.test(["diff", "--cached", "--quiet", "--no-ext-diff"], local)) return false;
    await git.run(["commit", "--no-verify", "--quiet", "-m", message], { ...local, identity });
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

  /** The full id of a commit named by an untrusted, possibly abbreviated id; null when it names none. */
  private async resolveCommit(
    workspace: Workspace,
    sha: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!/^[0-9a-f]{7,64}$/u.test(sha)) return null;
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
      ...(check.regenerated === undefined ? {} : { regenerated: check.regenerated }),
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
      readonly regenerated?: readonly string[];
      readonly commit?: string;
      readonly baseTip?: () => Promise<string>;
      readonly signal?: AbortSignal;
    },
  ): Promise<PushFacts | PushOutcome> {
    const { git, log, pushPolicy } = this.options;
    const local = at(workspace, request.signal);
    const { host, expected } = request;
    const { repo } = workspace;
    // Refused before any work: writes are off, or the host is not the guarded one.
    assertWritable(host, repo, PUSH_OP);
    assertPlainRemote(request.remoteUrl, repo.slug);
    assertFullSha(expected, "the expected remote head");
    if (request.mergedBase !== undefined) assertFullSha(request.mergedBase, "the merged base");
    const refuse = (violations: PushViolation[]): PushOutcome => {
      log.event("workspace.push.refused", {
        thread: workspace.threadKey,
        rules: [...new Set(violations.map((violation) => violation.rule))],
      });
      return { kind: "refused", violations };
    };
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
    const markerLines = new Map<string, number>();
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
      const merged = await this.autoMerge(workspace, expected, mergedBase, request.signal);
      const pair = { ours: expected, theirs: mergedBase };
      for (const file of merged.conflictedPaths ?? []) {
        const text = await this.textAt(workspace, merged.tree, file, request.signal);
        markerLines.set(file, countMarkerLines(text ?? "", pair));
      }
    }
    const facts = await readPushFacts(git, {
      ...local,
      expectedBranch: workspace.branch,
      branch: agent.branch,
      startHead: workspace.headSha,
      remoteHead: expected,
      newHead: agent.sha,
      isTest: pathMatcher(pushPolicy.testPaths),
      support: pushPolicy.harnessPaths.length > 0,
      ...(baseTip === undefined ? {} : { baseTip }),
      markerLines,
      ...(request.regenerated === undefined ? {} : { regenerated: request.regenerated }),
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

  async push(workspace: Workspace, request: PushRequest): Promise<PushOutcome> {
    const { git, log } = this.options;
    const local = at(workspace, request.signal);
    const { host, signal } = request;
    const { repo } = workspace;
    const expected = request.expectedRemoteHead ?? workspace.headSha;
    const facts = await this.inspectPush(workspace, {
      ...{ host, expected, remoteUrl: request.auth.url },
      ...(request.mergedBase === undefined ? {} : { mergedBase: request.mergedBase }),
      ...(request.regenerated === undefined ? {} : { regenerated: request.regenerated }),
      ...(request.commit === undefined ? {} : { commit: request.commit }),
      ...(request.baseTip === undefined ? {} : { baseTip: request.baseTip }),
      ...(signal === undefined ? {} : { signal }),
    });
    if ("kind" in facts) return facts;

    // In shadow the remote is not contacted at all: the credential is a stand-in.
    if (writeModeOf(host, repo) === "live") {
      assertPushCredential(request.auth, repo);
      // Check, then act: the remote must still be where the run believes it is.
      const before = await this.remoteHead(workspace, request.auth, request.signal);
      if (before !== expected) return { kind: "head-moved", remoteHead: before };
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
      if (after === expected) throw error;
      if (after !== facts.newHead) return { kind: "head-moved", remoteHead: after };
    }
    const confirmed = await this.remoteHead(workspace, request.auth);
    if (confirmed !== facts.newHead) return { kind: "head-moved", remoteHead: confirmed };
    log.event("workspace.pushed", { thread: workspace.threadKey, head: facts.newHead });
    return { kind: "pushed", head: facts.newHead, files: facts.files.length };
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

/** Options that make a git call use the host's git directory and never discover one. */
function at(
  workspace: Workspace,
  signal?: AbortSignal,
): { cwd: string; gitDir: string; workTree: string; signal?: AbortSignal } {
  const base = { cwd: workspace.hostDir, gitDir: workspace.gitDir, workTree: workspace.path };
  return signal === undefined ? base : { ...base, signal };
}
