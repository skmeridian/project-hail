/**
 * The only way to create a tracked resource: register it in the ledger
 * first, create it second, and release it in `finally`.
 *
 * Releasing is the same code path for an owner cleaning up after itself and
 * for the janitor cleaning up after a crash: take the removal (compare and
 * set), remove the thing, then record the outcome. A failed removal is never
 * swallowed: it stays in the ledger with its error and is retried.
 */
import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import path from "node:path";

import type { RemoveTreeOptions } from "../util/fsRemove.js";
import { errorCode, isInside, removeTree } from "../util/fsRemove.js";
import type {
  NewResource,
  OwnerRef,
  ResourceKind,
  ResourceRecord,
  ResourceStore,
} from "./resources.js";
import { PATH_KINDS, RESOURCE_MARKER_FILE } from "./resources.js";

/** Structured events from the cleanup code; a core `Logger` satisfies it. */
export interface CleanupLog {
  event(name: string, fields?: Readonly<Record<string, string | number | boolean | null>>): void;
}

/** What a remover reports. `removed` means verified gone, including "was never there". */
export type RemoveOutcome =
  | { readonly removed: true; readonly bytes?: number; readonly note?: string }
  | { readonly removed: false; readonly error: string };

/**
 * Removes the thing one ledger row names. It must be idempotent (the thing
 * may already be gone) and must verify the row is really its own to remove:
 * a process remover checks the process is the one that was tracked, not a
 * recycled process id; a branch remover never deletes a branch that an open
 * pull request targets.
 */
export type ResourceRemover = (resource: ResourceRecord) => Promise<RemoveOutcome>;

/** Removers by kind. A kind without one cannot be released, and says so. */
export type Removers = Partial<Record<ResourceKind, ResourceRemover>>;

/**
 * The generation of a file: its inode and creation time. A creator records
 * it at registration (after creating the file) so that a different file
 * later written at the same path is not removed in its place.
 */
export async function fileGeneration(target: string): Promise<string> {
  const stat = await nodeFs.lstat(target);
  return `${String(stat.ino)}:${String(Math.floor(stat.birthtimeMs))}`;
}

/** Reads the marker file of a tracked directory; null when there is none. */
async function readMarker(directory: string): Promise<string | null> {
  const file = path.join(directory, RESOURCE_MARKER_FILE);
  try {
    const stat = await nodeFs.lstat(file);
    if (!stat.isFile() || stat.size > 512) return null;
    return (await nodeFs.readFile(file, "utf8")).trim();
  } catch {
    return null;
  }
}

/**
 * Is the thing at `locator` still the resource that was registered?
 * `absent` and `ours` may be removed; `other` must be left alone.
 */
async function identify(locator: string, generation: string): Promise<"absent" | "ours" | "other"> {
  let stat;
  try {
    stat = await nodeFs.lstat(locator);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "absent";
    throw error;
  }
  if (stat.isSymbolicLink()) return "other";
  if (!stat.isDirectory()) return (await fileGeneration(locator)) === generation ? "ours" : "other";
  const marker = await readMarker(locator);
  if (marker !== null) return marker === generation ? "ours" : "other";
  // No marker: ours only if the creator died between mkdir and writing it,
  // in which case the directory is still empty.
  return (await nodeFs.readdir(locator)).length === 0 ? "ours" : "other";
}

/** Directories under the roots (two levels deep) whose marker file holds `marker`. */
async function findByMarker(roots: readonly string[], marker: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    let names: string[];
    try {
      names = await nodeFs.readdir(directory);
    } catch {
      return;
    }
    for (const name of names) {
      const child = path.join(directory, name);
      const stat = await nodeFs.lstat(child).catch(() => null);
      if (stat === null || !stat.isDirectory() || stat.isSymbolicLink()) continue;
      if ((await readMarker(child)) === marker) found.push(child);
      else if (depth < 2) await visit(child, depth + 1);
    }
  };
  for (const root of roots) await visit(root, 1);
  return found;
}

/**
 * A remover for path resources, confined to the managed roots: a locator
 * outside every root is refused, never deleted, whatever the ledger says.
 * A ledger row is data, and data must not be able to aim a recursive delete.
 *
 * When the row carries a generation, the path is removed only if it still is
 * the registered resource (its marker file, or for a file its identity,
 * matches). A path that was reused by something else is left in place and
 * the row is closed with a note. An intent that never got a locator is found
 * by its marker.
 *
 * It also checks for itself that the row belongs to this host. A path names
 * a different thing on every machine, so a row registered elsewhere is
 * refused here whoever asked: the remover does not rely on its callers
 * having filtered by host.
 *
 * @param localHost the machine identity of this process, as rows record it.
 */
export function pathRemover(
  roots: readonly string[],
  localHost: string,
  options: Omit<RemoveTreeOptions, "root"> = {},
): ResourceRemover {
  const remove = async (root: string, target: string): Promise<RemoveOutcome> => {
    const result = await removeTree(target, { ...options, root });
    if (result.removed) return { removed: true, bytes: result.bytes };
    const first = result.failures[0];
    const detail = first === undefined ? "unknown" : `${first.code} at ${first.path}`;
    return {
      removed: false,
      error: `${String(result.failureCount)} entries could not be removed (first: ${detail})`,
    };
  };
  return async (resource) => {
    if (resource.host !== localHost) {
      return {
        removed: false,
        error: "registered on another host; refusing to delete a path of the same name here",
      };
    }
    if (resource.locator === "") {
      if (resource.marker === undefined) return { removed: true, note: "nothing to find" };
      let bytes = 0;
      for (const target of await findByMarker(roots, resource.marker)) {
        const root = roots.find((candidate) => isInside(candidate, target));
        if (root === undefined) continue;
        const outcome = await remove(root, target);
        if (!outcome.removed) return outcome;
        bytes += outcome.bytes ?? 0;
      }
      return { removed: true, bytes, note: "found by marker" };
    }
    const root = roots.find((candidate) => isInside(candidate, resource.locator));
    if (root === undefined) {
      return { removed: false, error: "locator is outside every managed root; refusing to delete" };
    }
    if (resource.generation !== undefined) {
      const identity = await identify(resource.locator, resource.generation);
      if (identity === "other") {
        return {
          removed: true,
          note: "left in place: the path now holds something else (generation mismatch)",
        };
      }
    }
    return remove(root, resource.locator);
  };
}

/** Path removers for every path kind over the given roots. */
export function pathRemovers(
  roots: readonly string[],
  localHost: string,
  options: Omit<RemoveTreeOptions, "root"> = {},
): Removers {
  const remover = pathRemover(roots, localHost, options);
  const removers: Removers = {};
  for (const kind of PATH_KINDS) removers[kind] = remover;
  return removers;
}

/** What releasing code needs. */
export interface ReleaseDeps {
  readonly store: ResourceStore;
  readonly removers: Removers;
  readonly log?: CleanupLog;
}

/** How one release ended. */
export type ReleaseResult =
  | { readonly status: "released"; readonly bytes: number }
  /** Someone else is removing it, it changed since it was read, or it is already released. */
  | { readonly status: "skipped" }
  | { readonly status: "failed"; readonly error: string };

/**
 * Removes one resource and records the outcome. Never throws for a removal
 * that failed: the row stays `releasing` with the error and an attempt count,
 * and the janitor retries it with backoff.
 *
 * @param options.ifVersion release only if the row is unchanged since the
 *   caller read it (the janitor acting on a plan).
 * @param options.staleAfterMs how old an interrupted removal must be before
 *   this call takes it over. Default one minute.
 */
export async function releaseResource(
  deps: ReleaseDeps,
  id: string,
  options: { ifVersion?: number; staleAfterMs?: number } = {},
): Promise<ReleaseResult> {
  const taken = await deps.store.beginRelease(id, {
    staleAfterMs: options.staleAfterMs ?? 60_000,
    ...(options.ifVersion === undefined ? {} : { ifVersion: options.ifVersion }),
  });
  if (taken === null) return { status: "skipped" };

  const remover = deps.removers[taken.kind];
  let outcome: RemoveOutcome;
  if (remover === undefined) {
    outcome = { removed: false, error: `no remover is configured for kind ${taken.kind}` };
  } else {
    try {
      outcome = await remover(taken);
    } catch (error) {
      outcome = { removed: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  if (!outcome.removed) {
    await deps.store.failRelease(id, outcome.error);
    deps.log?.event("resource.release.failed", {
      resource: id,
      kind: taken.kind,
      attempts: taken.attempts + 1,
      error: outcome.error,
    });
    return { status: "failed", error: outcome.error };
  }
  await deps.store.completeRelease(id, {
    ...(outcome.bytes === undefined ? {} : { sizeBytes: outcome.bytes }),
    ...(outcome.note === undefined ? {} : { note: outcome.note }),
  });
  return { status: "released", bytes: outcome.bytes ?? 0 };
}

/** A registered resource and the way to release it. */
export interface Tracked {
  readonly resource: ResourceRecord;
  /**
   * Removes the resource and marks it released. Safe to call more than once
   * and never throws; a failure is recorded in the ledger for the janitor.
   */
  release(): Promise<ReleaseResult>;
}

/**
 * Registers a resource BEFORE the caller creates it. Use the returned
 * `release` in a `finally`. If the process dies before that, the janitor
 * finds the row and removes the resource.
 */
export async function registerResource(deps: ReleaseDeps, resource: NewResource): Promise<Tracked> {
  const record = await deps.store.register(resource);
  return {
    resource: record,
    release: async () => {
      try {
        return await releaseResource(deps, record.id);
      } catch (error) {
        // The ledger itself was unreachable. The row is still there, so the
        // janitor will finish the job; the caller's own result must survive.
        const message = error instanceof Error ? error.message : String(error);
        deps.log?.event("resource.release.failed", { resource: record.id, error: message });
        return { status: "failed", error: message };
      }
    },
  };
}

/**
 * Registers a resource, creates it, runs `use`, and releases it whatever
 * happens: on success, on a thrown error, and when `create` itself fails
 * half way. The error from `create` or `use` is the one the caller sees.
 */
export async function withResource<T>(
  deps: ReleaseDeps,
  resource: NewResource,
  create: (record: ResourceRecord) => Promise<void>,
  use: (record: ResourceRecord) => Promise<T>,
): Promise<T> {
  const tracked = await registerResource(deps, resource);
  try {
    await create(tracked.resource);
    return await use(tracked.resource);
  } finally {
    await tracked.release();
  }
}

/** Where and for whom a tracked directory is made. */
export interface TempDirOptions {
  /** The managed root to create it in. It must be one of the roots the removers cover. */
  readonly root: string;
  readonly host: string;
  readonly owner: OwnerRef;
  /** Leading part of the directory name, for humans reading a listing. Default `tmp`. */
  readonly prefix?: string;
  /** Hard ceiling on its lifetime if the release never runs. Default: the ledger's. */
  readonly ttlMs?: number;
  /** Clock for the expiry. Default the system clock. */
  readonly now?: () => Date;
}

/**
 * Runs `fn` with a fresh, empty, tracked directory of the given kind and
 * removes it afterwards. The directory name is random, so two calls never
 * share one and a ledger row always names exactly one directory.
 */
export async function withTrackedDir<T>(
  deps: ReleaseDeps,
  kind: Extract<ResourceKind, "tempdir" | "job-home">,
  options: TempDirOptions,
  fn: (directory: string) => Promise<T>,
): Promise<T> {
  const prefix = (options.prefix ?? "tmp").replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 40);
  const directory = path.join(path.resolve(options.root), `${prefix}-${randomUUID()}`);
  const now = (options.now ?? (() => new Date()))();
  // Written into the directory, so that a different directory later created
  // at the same path is never removed in its place.
  const generation = randomUUID();
  return withResource(
    deps,
    {
      kind,
      locator: directory,
      generation,
      host: options.host,
      owner: options.owner,
      ...(options.ttlMs === undefined
        ? {}
        : { expiresAt: new Date(now.getTime() + options.ttlMs) }),
    },
    async () => {
      await nodeFs.mkdir(directory, { recursive: true });
      await nodeFs.writeFile(path.join(directory, RESOURCE_MARKER_FILE), generation);
    },
    () => fn(directory),
  );
}

/** Runs `fn` with a fresh tracked temporary directory and removes it afterwards. */
export function withTempDir<T>(
  deps: ReleaseDeps,
  options: TempDirOptions,
  fn: (directory: string) => Promise<T>,
): Promise<T> {
  return withTrackedDir(deps, "tempdir", options, fn);
}
