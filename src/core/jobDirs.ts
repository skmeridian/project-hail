/**
 * Per-job home, temp and cache directories for child processes.
 *
 * A child that inherits the machine's HOME and temp directory writes caches,
 * config and scratch files where no ledger row names them, and that is how a
 * disk fills up unnoticed. Every child is therefore pointed at one tracked
 * directory that dies with the job, or, for caches worth sharing, at a
 * bounded shared store the janitor keeps under quota.
 */
import * as nodeFs from "node:fs/promises";
import path from "node:path";

import type { ReleaseDeps, TempDirOptions } from "./resourceTracking.js";
import { withTrackedDir } from "./resourceTracking.js";

/** The directories of one job and the environment that points a child at them. */
export interface JobDirs {
  /** The tracked directory that holds the others. */
  readonly root: string;
  readonly home: string;
  readonly tmp: string;
  readonly cache: string;
  /** Environment variables to MERGE into a child's allowlisted environment. */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Builds the environment that keeps a child's writes inside `root`: the home
 * directory (POSIX and Windows spellings), the temp directory (all three
 * spellings), the XDG base directories and the common package-manager caches.
 *
 * `sharedCaches` redirects named cache variables to a bounded shared store
 * instead (for example `{ npm_config_cache: "<deps root>/npm" }`), so
 * downloads survive the job without escaping the janitor.
 */
export function jobDirEnv(
  root: string,
  sharedCaches: Readonly<Record<string, string>> = {},
): Omit<JobDirs, "root"> {
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  const cache = path.join(root, "cache");
  return {
    home,
    tmp,
    cache,
    env: {
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      npm_config_cache: path.join(cache, "npm"),
      PIP_CACHE_DIR: path.join(cache, "pip"),
      ...sharedCaches,
    },
  };
}

/**
 * Runs `fn` with a tracked per-job directory (kind `job-home`) containing
 * `home`, `tmp` and `cache`, and removes all of it afterwards, on success and
 * on failure. If the process dies first, the janitor removes it.
 */
export async function withJobDirs<T>(
  deps: ReleaseDeps,
  options: TempDirOptions & { readonly sharedCaches?: Readonly<Record<string, string>> },
  fn: (dirs: JobDirs) => Promise<T>,
): Promise<T> {
  return withTrackedDir(deps, "job-home", { prefix: "job", ...options }, async (root) => {
    const dirs = jobDirEnv(root, options.sharedCaches);
    for (const directory of [dirs.home, dirs.tmp, dirs.cache]) {
      await nodeFs.mkdir(directory, { recursive: true });
    }
    return fn({ root, ...dirs });
  });
}
