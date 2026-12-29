import { AsyncLocalStorage } from "node:async_hooks";

import type { HailConfig } from "../../config/types.js";
import { RunnersPausedError } from "../../core/types.js";
import type { Handler, Logger } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { repoKeyFor, repoRefFromKey } from "../../forge/types.js";
import type { WriteMode } from "../../forge/writeGuard.js";
import { withFurtherSendCheck } from "../../util/sendCheck.js";
import type { ConfigNow } from "./configNow.js";
import { NONE_ENDING } from "./endingRepos.js";
import type { EndingRepos } from "./endingRepos.js";
import { listedRepo, writeModeFor } from "./forges.js";
import { repoOfJob } from "../../pipeline/jobRepo.js";
import type { LastLook } from "./lastLooks.js";

const STRICTNESS: Readonly<Record<WriteMode, number>> = { live: 0, shadow: 1, off: 2 };

/** The mode that lets less through. Pure. */
export function stricterMode(a: WriteMode, b: WriteMode): WriteMode {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
}

interface Told {
  readonly repo: RepoRef;
  readonly mode: WriteMode;
  /** The job ends what Hail started in a repository that the file gave up. */
  readonly last?: true;
}

/** What one job was told, by repository. */
interface Job {
  readonly told: Map<string, Told>;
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
 *   An agent at work is ended too, a few seconds later ({@link holds}).
 *   The job goes back to the queue and starts over in the mode that holds.
 * - For a repository that the file gave up, one kind of job still runs
 *   ({@link lastLookOf}, ADR 0012): the look that takes Hail's entry out of
 *   the merge queue, in shadow mode, whose only write that is, and the notice
 *   that this failed, in the mode the process started with.
 * - A repository that was given up before this process started (`ending`) is
 *   off for every other job, whatever the file says later. Its notice is
 *   posted: only an entry that Hail made in `live` is ever on record.
 */
export class JobModes {
  private readonly job = new AsyncLocalStorage<Job>();
  private readonly started: (repo: RepoRef) => WriteMode;

  constructor(
    private readonly first: HailConfig,
    /** The configuration as its file says now. */
    readonly current: ConfigNow,
    private readonly log: Logger,
    private readonly ending: Pick<EndingRepos, "includes"> = NONE_ENDING,
  ) {
    this.started = writeModeFor(first);
  }

  /** The mode of a repository: what the running job was told, outside a job what holds now. */
  readonly of = (repo: RepoRef): WriteMode => {
    const job = this.job.getStore();
    if (job === undefined) return this.now(repo);
    const key = this.keyOf(repo);
    const told = job.told.get(key) ?? { repo, mode: this.now(repo) };
    job.told.set(key, told);
    return told.mode;
  };

  /**
   * True when the file, as it was read last, switched off or no longer lists
   * a repository that this process started to serve. One that is routed to
   * another instance is that instance's work, and so are its entries. Also
   * true for one that was given up before the start and is only being ended.
   */
  gaveUp(repo: RepoRef): boolean {
    if (this.ending.includes(repo)) return true;
    if (this.started(repo) === "off") return false;
    const listed = listedRepo(this.current.known(), repo);
    return listed === undefined || (listed.owned && listed.mode === "off");
  }

  /** True inside a job that ends what Hail started in a repository the file gave up. */
  isLast(repo: RepoRef): boolean {
    return this.job.getStore()?.told.get(this.keyOf(repo))?.last === true;
  }

  /** True when the file, as it was read last, allows less than the running job was told. */
  outlived(repo: RepoRef): boolean {
    if (this.isLast(repo)) return false;
    const [from, to] = [this.of(repo), this.now(repo)];
    if (STRICTNESS[to] <= STRICTNESS[from]) return false;
    const job = this.job.getStore();
    if (job?.logged === false) {
      job.logged = true;
      this.log.event("repo.mode-changed", { repo: repo.slug, from, to });
    }
    return true;
  }

  /** Reads the file again; false when the running job was told more than it allows now. */
  async holds(repo: RepoRef): Promise<boolean> {
    await this.current.reread();
    return !this.outlived(repo);
  }

  /** The handler, run as one job. `isLastLook` tells the jobs that a given-up repository still gets. */
  readonly pinned = (handler: Handler, isLastLook: LastLook): Handler => {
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
      const start = async () => {
        await this.current.reread();
        // A job about a whole repository is pinned by its first question instead.
        const repo =
          repoRefFromKey(ctx.job.threadKey, this.first.default_forge) === null
            ? repoOfJob(ctx.job, this.first.default_forge)
            : null;
        if (repo !== null) {
          if (this.gaveUp(repo) && (await isLastLook(ctx.job))) {
            const live = this.ending.includes(repo) ? "live" : this.started(repo);
            const mode = ctx.job.kind === "run.notice" ? live : "shadow";
            job.told.set(this.keyOf(repo), { repo, mode, last: true });
          }
          // Told now: when the file changes after this, the job is handed back and not just ended.
          this.of(repo);
        }
        return handler(ctx);
      };
      return this.job.run(job, () => withFurtherSendCheck(check, start));
    };
  };

  private keyOf(repo: RepoRef): string {
    return repoKeyFor(repo, this.first.default_forge).toLowerCase();
  }

  private now(repo: RepoRef): WriteMode {
    return stricterMode(this.started(repo), writeModeFor(this.current.known())(repo));
  }
}
