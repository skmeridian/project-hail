import { AsyncLocalStorage } from "node:async_hooks";

import type { HailConfig } from "../../config/types.js";
import { RunnersPausedError } from "../../core/types.js";
import type { Handler, Logger } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { repoKeyFor } from "../../forge/types.js";
import type { WriteMode } from "../../forge/writeGuard.js";
import { withFurtherSendCheck } from "../../util/sendCheck.js";
import type { ConfigNow } from "./configNow.js";
import { writeModeFor } from "./forges.js";

const STRICTNESS: Readonly<Record<WriteMode, number>> = { live: 0, shadow: 1, off: 2 };

/** The mode that lets less through. Pure. */
export function stricterMode(a: WriteMode, b: WriteMode): WriteMode {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
}

/** What one job was told, by repository. */
interface Job {
  readonly told: Map<string, { readonly repo: RepoRef; readonly mode: WriteMode }>;
  logged: boolean;
}

/**
 * The write mode of every repository in a process that outlives a change to
 * its configuration file. The write guard and, through it, every store that
 * marks its rows as shadow get their answer here, so they cannot disagree.
 *
 * Invariants:
 * - The mode is the stricter one of what the process started with and what
 *   the file says now. So the file can take a repository down to `shadow` or
 *   `off` at once, and back up to what it was at the start, never further:
 *   the checks before a live run are made at start.
 * - A job keeps the first answer it got to its end. It never holds one step
 *   back and announces the next, and what it records is what it did.
 * - That can only make a job stricter. Once the file is stricter than what
 *   the job was told, the job sends nothing more: {@link outlived} ends it at
 *   its next look, and the check before every request refuses what is left.
 *   The job goes back to the queue and starts over in the mode that holds.
 */
export class JobModes {
  private readonly job = new AsyncLocalStorage<Job>();
  private readonly started: (repo: RepoRef) => WriteMode;

  constructor(
    private readonly first: HailConfig,
    /** The configuration as its file says now. */
    readonly current: ConfigNow,
    private readonly log: Logger,
  ) {
    this.started = writeModeFor(first);
  }

  /** The mode of a repository: what the running job was told, outside a job what holds now. */
  readonly of = (repo: RepoRef): WriteMode => {
    const job = this.job.getStore();
    if (job === undefined) return this.now(repo);
    const key = repoKeyFor(repo, this.first.default_forge).toLowerCase();
    const told = job.told.get(key) ?? { repo, mode: this.now(repo) };
    job.told.set(key, told);
    return told.mode;
  };

  /** True when the file, as it was read last, allows less than the running job was told. */
  outlived(repo: RepoRef): boolean {
    const [from, to] = [this.of(repo), this.now(repo)];
    if (STRICTNESS[to] <= STRICTNESS[from]) return false;
    const job = this.job.getStore();
    if (job?.logged === false) {
      job.logged = true;
      this.log.event("repo.mode-changed", { repo: repo.slug, from, to });
    }
    return true;
  }

  /** The handler, run as one job. */
  readonly pinned = (handler: Handler): Handler => {
    return (ctx) => {
      const job: Job = { told: new Map(), logged: false };
      const check = async (): Promise<void> => {
        await this.current.reread();
        for (const { repo } of job.told.values()) {
          if (this.outlived(repo)) {
            throw new RunnersPausedError(
              "the repository's mode changed during the job",
              new Date(0),
            );
          }
        }
      };
      return this.job.run(job, () => withFurtherSendCheck(check, async () => handler(ctx)));
    };
  };

  private now(repo: RepoRef): WriteMode {
    return stricterMode(this.started(repo), writeModeFor(this.current.known())(repo));
  }
}
