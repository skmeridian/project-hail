import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  Clock,
  NewResource,
  ResourceRecord,
  ResourceTracker,
  TimerHandle,
} from "../../../src/core/types.js";
import type { Exec, ExecResult, ExecSpec } from "../../../src/workspace/exec.js";
import { NodeExec } from "../../../src/workspace/exec.js";
import type { CommitIdentity } from "../../../src/workspace/git.js";
import { GitRunner } from "../../../src/workspace/git.js";
import type { AdvisoryLock } from "../../../src/workspace/lock.js";
import type { ObjectFormat } from "../../../src/workspace/objectFormat.js";
import { removeTree } from "../../../src/workspace/remove.js";

/** An invented identity for commits made by tests. */
export const TEST_IDENTITY: CommitIdentity = { name: "hail-bot", email: "hail-bot.invalid" };

/** A real clock, for code that compares against file times. */
export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  setTimer(fn: () => void, ms: number): TimerHandle {
    const timer = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(timer) };
  },
};

/**
 * A stand-in for the cross-process lock: exclusive per key within this
 * process, and it counts how often it was taken.
 */
export function memoryAdvisory(): AdvisoryLock & { taken: string[] } {
  const held = new Set<string>();
  const taken: string[] = [];
  const lock: AdvisoryLock = (key) => {
    if (held.has(key)) return Promise.reject(new Error(`advisory lock ${key} is already held`));
    held.add(key);
    taken.push(key);
    return Promise.resolve(() => {
      held.delete(key);
      return Promise.resolve();
    });
  };
  return Object.assign(lock, { taken });
}

/** An in-memory resource ledger that records the order of calls. */
export class MemoryTracker implements ResourceTracker {
  readonly records = new Map<string, ResourceRecord>();
  /** Called at registration, to prove nothing exists on disk yet. */
  onRegister: ((resource: NewResource) => Promise<void>) | undefined;
  private next = 1;

  async register(resource: NewResource): Promise<ResourceRecord> {
    await this.onRegister?.(resource);
    const record: ResourceRecord = {
      ...resource,
      id: `res-${String(this.next++)}`,
      state: "active",
      createdAt: new Date(),
      releasedAt: null,
    };
    this.records.set(record.id, record);
    return record;
  }

  release(resourceId: string): Promise<void> {
    const record = this.records.get(resourceId);
    if (record !== undefined) {
      this.records.set(resourceId, { ...record, state: "released", releasedAt: new Date() });
    }
    return Promise.resolve();
  }

  extend(resourceId: string, expiresAt: Date): Promise<boolean> {
    const record = this.records.get(resourceId);
    if (record?.state !== "active") return Promise.resolve(false);
    this.records.set(resourceId, { ...record, expiresAt });
    return Promise.resolve(true);
  }

  isNeeded(resourceId: string): Promise<boolean> {
    return Promise.resolve(this.active().some((row) => row.dependsOn === resourceId));
  }

  /** Rows not yet released. */
  active(): ResourceRecord[] {
    return [...this.records.values()].filter((record) => record.state === "active");
  }
}

/** Wraps the real process boundary and records every invocation. */
export class RecordingExec implements Exec {
  readonly calls: ExecSpec[] = [];
  private readonly inner = new NodeExec();

  run(spec: ExecSpec): Promise<ExecResult> {
    this.calls.push(spec);
    return this.inner.run(spec);
  }
}

/** A temporary directory for one test file, with the tools to prove it is cleaned up. */
export interface TempRoot {
  readonly dir: string;
  readonly exec: RecordingExec;
  readonly git: GitRunner;
  /** Removes the directory and fails if anything is left behind. */
  dispose(): Promise<void>;
}

/** Creates a temporary root. Call `dispose` in an `after` hook. */
export async function makeTempRoot(): Promise<TempRoot> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "hail-ws-test-")));
  const exec = new RecordingExec();
  const git = new GitRunner({ exec, hostEnv: process.env });
  return {
    dir,
    exec,
    git,
    async dispose(): Promise<void> {
      await removeTree(path.dirname(dir), dir);
      const left = (await readdir(path.dirname(dir))).filter((name) => name === path.basename(dir));
      assert.deepEqual(left, [], "the test left its temporary directory behind");
    },
  };
}

/**
 * The object format of the test remotes. `HAIL_TEST_OBJECT_FORMAT=sha256` runs
 * every test here that makes its remote with `makeOrigin` in the other format.
 */
export const TEST_FORMAT: ObjectFormat =
  process.env["HAIL_TEST_OBJECT_FORMAT"] === "sha256" ? "sha256" : "sha1";

/** A bare "remote" repository and a seed clone used to add commits to it. */
export interface Origin {
  /** The path used as the remote URL. */
  readonly url: string;
  readonly seed: string;
  /** Writes files in the seed clone, commits on `branch` and pushes. Returns the new commit id. */
  commit(branch: string, files: Readonly<Record<string, string>>, message: string): Promise<string>;
  /** Creates `branch` at `from` in the seed clone and pushes it. Returns its commit id. */
  branch(branch: string, from: string): Promise<string>;
}

/** Creates a remote with one commit on `main`. */
export async function makeOrigin(
  root: TempRoot,
  name = "origin",
  format: ObjectFormat = TEST_FORMAT,
): Promise<Origin> {
  const url = path.join(root.dir, `${name}.git`);
  const seed = path.join(root.dir, `${name}-seed`);
  const { git } = root;
  const init = ["init", "--quiet", "--initial-branch=main"];
  if (format === "sha256") init.push("--object-format=sha256");
  await git.run([...init, "--bare", "--", url], { cwd: root.dir });
  await git.run([...init, "--", seed], { cwd: root.dir });
  await git.run(["remote", "add", "origin", url], { cwd: seed });
  const origin: Origin = {
    url,
    seed,
    async commit(branch, files, message) {
      const current = await git.text(["symbolic-ref", "--short", "HEAD"], { cwd: seed });
      if (current !== branch) await git.run(["checkout", "--quiet", branch], { cwd: seed });
      return commitFiles(git, seed, files, message, branch);
    },
    async branch(branch, from) {
      await git.run(["checkout", "--quiet", "-B", branch, from], { cwd: seed });
      await git.run(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], { cwd: seed });
      return git.text(["rev-parse", "HEAD"], { cwd: seed });
    },
  };
  await commitFiles(git, seed, { "README.md": "widgets\n" }, "initial commit", "main");
  return origin;
}

/** Writes files, commits them and, when `pushTo` is given, pushes the branch. Returns the commit id. */
export async function commitFiles(
  git: GitRunner,
  dir: string,
  files: Readonly<Record<string, string>>,
  message: string,
  pushTo?: string,
): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
  await git.run(["add", "--all"], { cwd: dir });
  await git.run(["commit", "--quiet", "-m", message], { cwd: dir, identity: TEST_IDENTITY });
  if (pushTo !== undefined) {
    await git.run(["push", "--quiet", "origin", `HEAD:refs/heads/${pushTo}`], { cwd: dir });
  }
  return git.text(["rev-parse", "HEAD"], { cwd: dir });
}
