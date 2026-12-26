import { lstat, mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Clock, Logger, ResourceTracker } from "../core/types.js";
import type { RepoRef } from "../forge/types.js";
import type { GitAuth, GitRunner } from "./git.js";
import type { KeyedLock } from "./lock.js";
import { initBare, readObjectFormat } from "./objectFormat.js";
import type { ObjectFormat } from "./objectFormat.js";
import type { WorkRootLayout } from "./paths.js";
import { safeDirName } from "./paths.js";
import { clearStaleGitLocks, pathExists, removeTree } from "./remove.js";
import type { CacheLimits, CachePolicy } from "./types.js";

const STAMP = "hail-resource.json";

/** What the mirror cache needs from its host. */
export interface MirrorCacheOptions {
  readonly git: GitRunner;
  readonly layout: WorkRootLayout;
  readonly lock: KeyedLock;
  readonly tracker: ResourceTracker;
  readonly clock: Clock;
  readonly log: Logger;
  /** This host's name in the ledger. */
  readonly host: string;
  readonly policy: CachePolicy;
}

/** A mirror removed by `prune`. */
export interface PrunedMirror {
  readonly path: string;
  readonly bytes: number;
}

/**
 * The shared object cache: one bare mirror per repository under the work
 * root. It is what makes ephemeral workspaces affordable, because a new
 * workspace hard-links the mirror's objects instead of downloading them.
 *
 * It is a cache in the strict sense. A workspace made from it does not
 * depend on it afterwards (objects are linked or copied, never borrowed
 * through an alternates file), so removing or repacking a mirror can never
 * corrupt a workspace. While a workspace is being made the mirror's lock is
 * held, which is the only time the mirror is referenced; fetching, pruning
 * and removal take the same lock, and automatic garbage collection is off
 * for every host git call. A mirror keeps the object format it was made with;
 * one of another format than the repository has now is removed and made
 * again, because git cannot fetch into it. Every mirror is
 * a ledger resource with a time-to-live that each use extends, and `prune`
 * bounds the count and the total size.
 */
export class MirrorCache {
  private readonly options: MirrorCacheOptions;

  constructor(options: MirrorCacheOptions) {
    this.options = options;
  }

  /** The mirror directory for a repository. */
  mirrorPath(repo: RepoRef): string {
    return path.join(
      this.options.layout.cache,
      `${safeDirName("m", `${repo.forgeId}/${repo.slug}`)}.git`,
    );
  }

  /**
   * Creates `dest` as a bare git directory holding the mirror's objects,
   * with no remote configured. Returns false when the cache is
   * off or could not be used; the caller then fetches from the remote
   * directly. A cache problem is never a job failure.
   */
  async cloneInto(
    repo: RepoRef,
    auth: GitAuth,
    dest: string,
    format: ObjectFormat,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.options.policy.enabled) return false;
    const { git, lock, log, layout } = this.options;
    const mirror = this.mirrorPath(repo);
    const run = { ...(signal === undefined ? {} : { signal }) };
    return lock.withLock(
      mirror,
      async () => {
        try {
          await this.ensureMirror(mirror, format);
          if (await this.isStale(mirror)) {
            await git.run(
              ["fetch", "--prune", "--no-tags", "--", auth.url, "+refs/heads/*:refs/heads/*"],
              { cwd: mirror, auth, transfer: true, ...run },
            );
          }
          // A bare clone: the destination is a git directory the host owns,
          // kept apart from the working tree an agent will write in.
          await git.run(["clone", "--local", "--bare", "--no-tags", "--", mirror, dest], {
            cwd: layout.cache,
            ...run,
          });
          // Keep nothing that names another repository: every transfer passes its URL explicitly.
          await git.run(["remote", "remove", "origin"], {
            cwd: layout.cache,
            gitDir: dest,
            ...run,
          });
          return true;
        } catch (error) {
          if (signal?.aborted === true) throw error;
          log.event("workspace.cache.unusable", {
            repo: repo.slug,
            error: error instanceof Error ? error.message : "unknown",
          });
          // A half-made destination must not be mistaken for a clone.
          await removeTree(layout.hostRoot, dest).catch(() => undefined);
          return false;
        }
      },
      signal,
    );
  }

  /** Makes sure the mirror exists in this format and is registered, and extends its time-to-live. */
  private async ensureMirror(mirror: string, format: ObjectFormat): Promise<void> {
    const { git, tracker, clock, host, policy, layout } = this.options;
    const expiresAt = new Date(clock.now().getTime() + policy.ttlMs);
    const stamp = path.join(mirror, STAMP);
    const known = await readStamp(stamp);
    const fits = (await readObjectFormat(mirror)) === format;
    if (known !== null && fits && (await pathExists(path.join(mirror, "HEAD")))) {
      try {
        // The mirror's lock is held; old lock files of a killed git are dropped.
        await clearStaleGitLocks(mirror, clock.now());
        await tracker.extend(known, expiresAt);
        await utimes(stamp, clock.now(), clock.now());
        return;
      } catch {
        // The ledger no longer knows this mirror: rebuild it under a new row.
      }
    }
    await removeTree(layout.hostRoot, mirror);
    if (known !== null && !fits) {
      await tracker.release(known);
      this.options.log.event("workspace.cache.format-changed", { format });
    }
    // Register before create: a crash from here on leaves a row the janitor can act on.
    const record = await tracker.register({
      kind: "cache",
      locator: mirror,
      host,
      owner: { kind: "host", id: host },
      expiresAt,
    });
    await mkdir(layout.cache, { recursive: true });
    await initBare(git, mirror, format, { cwd: layout.cache });
    await writeFile(stamp, JSON.stringify({ resourceId: record.id }), "utf8");
  }

  /** True when the mirror was never fetched or its last fetch is older than the policy allows. */
  private async isStale(mirror: string): Promise<boolean> {
    try {
      const fetched = await stat(path.join(mirror, "FETCH_HEAD"));
      return this.options.clock.now().getTime() - fetched.mtimeMs >= this.options.policy.maxAgeMs;
    } catch {
      return true;
    }
  }

  /**
   * Enforces the cache bounds: removes the least recently used mirrors until
   * the count and the total size are within `limits`. Each removal happens
   * under the mirror's lock and releases its ledger row. Safe to run at any
   * time, twice or concurrently.
   */
  async prune(limits: CacheLimits, signal?: AbortSignal): Promise<PrunedMirror[]> {
    const { layout, lock, tracker, log } = this.options;
    let names: string[];
    try {
      names = await readdir(layout.cache);
    } catch {
      return [];
    }
    const entries: { dir: string; bytes: number; usedAt: number }[] = [];
    for (const name of names) {
      const dir = path.join(layout.cache, name);
      const usedAt = await lstat(path.join(dir, STAMP)).then(
        (info) => info.mtimeMs,
        () => 0, // No stamp: not a usable mirror, so it goes first.
      );
      entries.push({ dir, bytes: await treeSize(dir), usedAt });
    }
    entries.sort((a, b) => b.usedAt - a.usedAt);
    const removed: PrunedMirror[] = [];
    let keptCount = 0;
    let keptBytes = 0;
    for (const entry of entries) {
      const fits =
        entry.usedAt > 0 &&
        keptCount + 1 <= (limits.maxEntries ?? Number.POSITIVE_INFINITY) &&
        keptBytes + entry.bytes <= (limits.maxBytes ?? Number.POSITIVE_INFINITY);
      if (fits) {
        keptCount += 1;
        keptBytes += entry.bytes;
        continue;
      }
      await lock.withLock(
        entry.dir,
        async () => {
          const resourceId = await readStamp(path.join(entry.dir, STAMP));
          await removeTree(layout.hostRoot, entry.dir);
          if (resourceId !== null) await tracker.release(resourceId);
        },
        signal,
      );
      removed.push({ path: entry.dir, bytes: entry.bytes });
      log.event("workspace.cache.pruned", { bytes: entry.bytes });
    }
    return removed;
  }
}

/** Reads the ledger id stored beside a resource, or null when it is missing or malformed. */
export async function readStamp(file: string): Promise<string | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const id = (parsed as { resourceId?: unknown }).resourceId;
    return typeof id === "string" && id.length > 0 && id.length <= 200 ? id : null;
  } catch {
    return null;
  }
}

/** Total size in bytes of a tree, counting links as links and never following them. */
export async function treeSize(target: string): Promise<number> {
  let info;
  try {
    info = await lstat(target);
  } catch {
    return 0;
  }
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const name of await readdir(target).catch(() => [])) {
    total += await treeSize(path.join(target, name));
  }
  return total;
}
