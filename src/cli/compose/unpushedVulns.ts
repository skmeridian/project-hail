import type { Db } from "../../core/db.js";
import { readShadowFiles } from "../../core/shadowCommits.js";
import type { ShadowCommitStore } from "../../core/shadowCommits.js";
import type { Logger } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { UnpushedVulnSource } from "../../pipeline/handlers/shadowVulns.js";
import type { SecuritySettings } from "../../security/fromConfig.js";
import { vulnScanDigest } from "../../security/outcome.js";
import { BundleDamagedError } from "../../workspace/commitBundle.js";
import { HeadMovedError } from "../../workspace/types.js";
import { endsJob, errorName, logScan, scanVulnerabilities } from "./headScans.js";
import type { ScanCheckouts } from "./scans.js";

/** What {@link createUnpushedVulns} is built on. */
export interface UnpushedVulnDeps {
  readonly db: Pick<Db, "query">;
  readonly shadowCommits: Pick<ShadowCommitStore, "read">;
  readonly log: Logger;
  /** Null: this worker has no workspace. */
  readonly checkouts: ScanCheckouts | null;
  readonly settingsOf: (repo: RepoRef) => SecuritySettings | undefined;
}

/** Documents and pictures: files for people, in which no package manager keeps a dependency. */
const HARMLESS = /\.(?:md|markdown|rst|adoc|png|jpe?g|gif|webp|svg|ico)$/iu;

/**
 * True when a change of the file may change what the audit commands find. Pure.
 *
 * Invariant: they are given nearly every file, and which of them they read is
 * their own affair. So every file counts unless it is known to be harmless: a
 * lockfile nobody thought of costs a scan too many, never a stale "clean".
 */
export const isAuditInput = (file: string): boolean => !HARMLESS.test(file);

/**
 * The vulnerability check of a stored fix: the same commands, settings, limits
 * and files as for a head on the code host, in a checkout of its own.
 *
 * Invariants:
 * - Fails closed: an error, a time limit or a missing tool is `unreadable`.
 * - The commit comes from the store and is checked whole before it is used.
 * - Nothing is stored here. A result for it never stands in `scan_result`.
 */
export function createUnpushedVulns(deps: UnpushedVulnDeps): UnpushedVulnSource {
  const { db, shadowCommits, log, checkouts, settingsOf } = deps;
  return {
    settingsOf: (repo) => {
      const settings = settingsOf(repo);
      return settings === undefined || settings.sourceIds.length === 0
        ? null
        : { config: vulnScanDigest(settings), maxAgeMs: settings.vulnMaxAgeMs };
    },
    sameInput: async (threadKey, commit, remoteSha) => {
      // A renamed file is in the list under both names (`commitChange`), so one that left is seen.
      const files = await readShadowFiles(db, threadKey, commit, remoteSha);
      return files !== null && !files.some(isAuditInput);
    },
    run: async (pull, commit, job) => {
      if (checkouts === null) throw new Error("this worker has no workspace to scan in");
      const { threadKey, signal } = job;
      const settings = settingsOf(pull.ref.repo);
      if (settings === undefined) return "unreadable";
      const stored = await shadowCommits.read(threadKey, commit);
      if (stored?.remoteSha !== pull.headSha) return "gone";
      try {
        const judged = await checkouts(
          pull,
          job,
          settings,
          stored,
        )((checkout) => scanVulnerabilities(settings, checkout, commit));
        signal.throwIfAborted();
        logScan(log, { thread: threadKey, head: commit, kind: "vulnerabilities" }, judged);
        return judged.outcome;
      } catch (error) {
        if (endsJob(error, signal)) throw error;
        if (error instanceof HeadMovedError) return "moved";
        const at = { thread: threadKey, head: commit, kind: "vulnerabilities" };
        log.event("scan.failed", { ...at, reason: errorName(error) });
        return error instanceof BundleDamagedError ? "gone" : "unreadable";
      }
    },
  };
}
