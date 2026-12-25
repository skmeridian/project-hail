import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Clock, Logger, ResourceTracker } from "../core/types.js";
import { readStamp, treeSize } from "./cache.js";
import type { KeyedLock } from "./lock.js";
import type { WorkRootLayout } from "./paths.js";
import { safeDirName } from "./paths.js";
import { removeTree } from "./remove.js";

const STAMP = "hail-resource.json";

/** What the dependency store needs from its host. */
export interface DependencyStoreOptions {
  readonly layout: WorkRootLayout;
  readonly lock: KeyedLock;
  readonly tracker: ResourceTracker;
  readonly clock: Clock;
  readonly log: Logger;
  /** This host's name in the ledger. */
  readonly host: string;
  /** A store unused for this long expires in the ledger. */
  readonly ttlMs: number;
  /** A store larger than this is removed whole by `enforce`. */
  readonly maxBytesPerStore: number;
}

/**
 * Shared directories for package-manager stores and download caches.
 *
 * Ephemeral workspaces would otherwise download every dependency for every
 * job, or each job would grow a private cache under some home directory
 * that nobody removes. A store is the bounded middle: one directory per
 * name under the work root, registered in the ledger before it is created,
 * with a time-to-live that each use extends and a size limit.
 *
 * A store is only ever a cache. `enforce` removes a store that grew past
 * its limit in one piece (its internal layout belongs to the package
 * manager, so trimming it file by file is not safe); the next job fills it
 * again.
 */
export class DependencyStore {
  private readonly options: DependencyStoreOptions;

  constructor(options: DependencyStoreOptions) {
    this.options = options;
  }

  /** The data directory of the store called `name`. It may not exist yet. */
  dataPath(name: string): string {
    return path.join(this.options.layout.deps, safeDirName("d", name), "data");
  }

  /**
   * Makes sure the store exists and is registered, extends its
   * time-to-live, and returns the directory a child process may be pointed
   * at (for example as a package manager's store or cache directory).
   */
  async use(name: string, signal?: AbortSignal): Promise<string> {
    const { layout, lock, tracker, clock, host, ttlMs } = this.options;
    const container = path.join(layout.deps, safeDirName("d", name));
    const stamp = path.join(container, STAMP);
    const data = path.join(container, "data");
    const expiresAt = new Date(clock.now().getTime() + ttlMs);
    return lock.withLock(
      container,
      async () => {
        const known = await readStamp(stamp);
        if (known !== null) {
          try {
            await tracker.extend(known, expiresAt);
            await mkdir(data, { recursive: true });
            await utimes(stamp, clock.now(), clock.now());
            return data;
          } catch {
            // The ledger no longer knows this store: start again under a new row.
          }
        }
        await removeTree(layout.root, container);
        // Register before create.
        const record = await tracker.register({
          kind: "cache",
          locator: container,
          host,
          owner: { kind: "host", id: host },
          expiresAt,
        });
        await mkdir(data, { recursive: true });
        await writeFile(stamp, JSON.stringify({ resourceId: record.id }), "utf8");
        return data;
      },
      signal,
    );
  }

  /**
   * Removes every store that is over the size limit or has no valid stamp,
   * and releases its ledger row. Returns the bytes freed. Safe to run at
   * any time, twice or concurrently; a job that finds its store gone simply
   * downloads again.
   */
  async enforce(signal?: AbortSignal): Promise<number> {
    const { layout, lock, tracker, log, maxBytesPerStore } = this.options;
    let freed = 0;
    for (const name of await readdir(layout.deps).catch(() => [])) {
      const container = path.join(layout.deps, name);
      await lock.withLock(
        container,
        async () => {
          const resourceId = await readStamp(path.join(container, STAMP));
          const bytes = await treeSize(container);
          if (resourceId !== null && bytes <= maxBytesPerStore) return;
          await removeTree(layout.root, container);
          if (resourceId !== null) await tracker.release(resourceId);
          freed += bytes;
          log.event("workspace.deps.removed", { bytes });
        },
        signal,
      );
    }
    return freed;
  }
}
