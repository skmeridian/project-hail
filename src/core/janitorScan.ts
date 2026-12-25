/**
 * Reads the disk for the janitor: what is under each managed root, how big
 * it is, and when it was last written. Read-only except for
 * {@link ensureManagedRoot}, which creates a root and its marker.
 *
 * Nothing here follows a link.
 */
import * as nodeFs from "node:fs/promises";
import path from "node:path";

import { measureTree } from "../util/diskSpace.js";
import { errorCode, isAcceptableRoot, isInside, isInsideOrEqual } from "../util/fsRemove.js";
import type { PathFacts, RootEntry, RootListing, RootRole } from "./janitorTypes.js";
import { ROOT_MARKER } from "./janitorTypes.js";
import type { ResourceRecord } from "./resources.js";
import { PATH_KINDS } from "./resources.js";

/** A directory the bot owns outright, and what it is used for. */
export interface ManagedRoot {
  readonly role: RootRole;
  readonly path: string;
}

/** Thrown for a root configuration the janitor refuses to work with. */
export class RootConfigError extends Error {
  override readonly name = "RootConfigError";
}

/**
 * Rejects roots that could make cleanup dangerous or ambiguous: relative or
 * shallow paths, and roots that contain one another (an entry would then be
 * judged twice, by two different rules).
 *
 * @throws {RootConfigError}
 */
export function assertUsableRoots(roots: readonly ManagedRoot[]): void {
  for (const root of roots) {
    if (!isAcceptableRoot(root.path)) {
      throw new RootConfigError(
        `${root.role} root ${root.path} must be an absolute path at least two levels deep`,
      );
    }
  }
  for (const a of roots) {
    for (const b of roots) {
      if (a !== b && isInsideOrEqual(a.path, b.path)) {
        throw new RootConfigError(
          `${b.role} root ${b.path} must not be the same as or inside ${a.role} root ${a.path}`,
        );
      }
    }
  }
}

/** The line of the marker file that names the installation. */
const MARKER_LINE = /^installation: (\S{1,200})\r?$/mu;

/**
 * Whose a managed root is.
 * - `ours`: its marker names this installation. Only here are untracked things deleted.
 * - `foreign`: its marker names another installation. Nothing in it is touched.
 * - `unmarked`: no marker, or one that names nobody.
 * - `linked`: the root is itself a symbolic link or a junction, or could not
 *   be examined. Removal resolves the root first, so a linked root would
 *   confine a delete to wherever the link points. A link above the root is
 *   the operator's own layout.
 */
export type RootState = "ours" | "foreign" | "unmarked" | "linked";

/** Reads whose a root is. A root that does not exist is `unmarked`. */
export async function rootState(root: string, installation: string): Promise<RootState> {
  try {
    if ((await nodeFs.lstat(root)).isSymbolicLink()) return "linked";
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "unmarked" : "linked";
  }
  try {
    const marker = path.join(root, ROOT_MARKER);
    const stat = await nodeFs.lstat(marker);
    if (!stat.isFile() || stat.size > 4096) return "unmarked";
    const named = MARKER_LINE.exec(await nodeFs.readFile(marker, "utf8"))?.[1];
    if (named === undefined) return "unmarked";
    return named === installation ? "ours" : "foreign";
  } catch {
    return "unmarked";
  }
}

/**
 * Creates a managed root and its marker file, and says whose the root is.
 *
 * The marker is what authorises the janitor to delete untracked entries, so
 * it is written only into a directory that is new or empty. A directory that
 * already holds other things is left as it is and stays `unmarked`: that is
 * how a mistyped path would otherwise lose someone's files.
 *
 * @throws {RootConfigError} for a relative or shallow path.
 */
export async function ensureManagedRoot(
  root: ManagedRoot,
  installation: string,
): Promise<RootState> {
  assertUsableRoots([root]);
  const before = await rootState(root.path, installation);
  if (before !== "unmarked") return before;
  await nodeFs.mkdir(root.path, { recursive: true });
  if ((await nodeFs.readdir(root.path)).length > 0) return "unmarked";
  await nodeFs
    .writeFile(
      path.join(root.path, ROOT_MARKER),
      "This directory is managed by Hail. Anything in it that Hail does not track is deleted.\n" +
        `installation: ${installation}\n`,
      { flag: "wx" },
    )
    .catch((error: unknown) => {
      if (errorCode(error) !== "EEXIST") throw error; // another process marked it first
    });
  return rootState(root.path, installation);
}

async function measured(target: string): Promise<RootEntry | null> {
  const measure = await measureTree(target);
  if (!measure.exists) return null;
  return {
    path: target,
    type: measure.type,
    exists: true,
    bytes: measure.bytes,
    newestMtimeMs: measure.newestMtimeMs,
    complete: measure.complete,
  };
}

/**
 * Lists sweep candidates under `directory`: every child, and, for a child
 * that merely CONTAINS tracked resources, its children too (so an untracked
 * sibling of a tracked workspace is seen at any depth). Returns total bytes.
 */
async function listCandidates(
  directory: string,
  tracked: readonly string[],
  entries: RootEntry[],
): Promise<number> {
  let total = 0;
  for (const name of await nodeFs.readdir(directory)) {
    const child = path.join(directory, name);
    const holdsTracked = tracked.some((locator) => isInside(child, locator));
    if (holdsTracked) {
      try {
        const stat = await nodeFs.lstat(child);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          const bytes = await listCandidates(child, tracked, entries);
          entries.push({
            path: child,
            type: "dir",
            exists: true,
            bytes,
            newestMtimeMs: stat.mtimeMs,
            complete: true,
          });
          total += bytes;
          continue;
        }
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
        throw error;
      }
    }
    const entry = await measured(child);
    if (entry === null) continue; // vanished while we were listing
    entries.push(entry);
    total += entry.bytes;
  }
  return total;
}

/** Lists every file (and every empty directory) under a prune root, at any depth. */
async function listFiles(directory: string, entries: RootEntry[]): Promise<number> {
  let total = 0;
  for (const name of await nodeFs.readdir(directory)) {
    const child = path.join(directory, name);
    let stat;
    try {
      stat = await nodeFs.lstat(child);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    const base = { path: child, exists: true, newestMtimeMs: stat.mtimeMs, complete: true };
    if (stat.isSymbolicLink()) {
      entries.push({ ...base, type: "link", bytes: 0 });
    } else if (stat.isDirectory()) {
      const before = entries.length;
      total += await listFiles(child, entries);
      // An empty directory is listed so that it ages out like a file would.
      if (entries.length === before) entries.push({ ...base, type: "dir", bytes: 0 });
    } else {
      entries.push({ ...base, type: "file", bytes: stat.size });
      total += stat.size;
    }
  }
  return total;
}

/**
 * Scans one managed root. A root that does not exist yet is an empty,
 * readable, unmarked root; a root that cannot be listed, or that is a link,
 * is `readable: false` and the janitor will not sweep it. The root of another
 * installation is not looked into.
 *
 * @param trackedLocators locators of the live path resources of every host.
 */
export async function scanRoot(
  root: ManagedRoot,
  trackedLocators: readonly string[],
  state: RootState,
): Promise<RootListing> {
  const entries: RootEntry[] = [];
  const base = { role: root.role, path: root.path };
  if (state === "linked" || state === "foreign") {
    const foreign = state === "foreign";
    return { ...base, readable: foreign, managed: false, foreign, totalBytes: 0, entries: [] };
  }
  try {
    const totalBytes =
      root.role === "transcripts" || root.role === "logs"
        ? await listFiles(root.path, entries)
        : await listCandidates(root.path, trackedLocators, entries);
    return { ...base, readable: true, managed: state === "ours", totalBytes, entries };
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ...base, readable: true, managed: false, totalBytes: 0, entries: [] };
    }
    return { ...base, readable: false, managed: false, totalBytes: 0, entries: [] };
  }
}

/**
 * Measures this host's path resources, reusing what the root scans already
 * measured so a tree is not walked twice.
 */
export async function measureResources(
  resources: readonly ResourceRecord[],
  host: string,
  listings: readonly RootListing[],
): Promise<Map<string, PathFacts>> {
  const scanned = new Map<string, PathFacts>();
  for (const listing of listings) {
    for (const entry of listing.entries) scanned.set(path.resolve(entry.path), entry);
  }
  const facts = new Map<string, PathFacts>();
  for (const row of resources) {
    if (row.host !== host || row.state === "released" || !PATH_KINDS.has(row.kind)) continue;
    if (row.locator === "") continue; // an intent: nothing to measure yet
    const known = scanned.get(path.resolve(row.locator));
    if (known !== undefined) {
      facts.set(row.id, known);
      continue;
    }
    const measure = await measureTree(row.locator);
    facts.set(row.id, {
      exists: measure.exists,
      bytes: measure.bytes,
      newestMtimeMs: measure.newestMtimeMs,
      complete: measure.complete,
    });
  }
  return facts;
}
