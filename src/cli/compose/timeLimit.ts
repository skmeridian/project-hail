import { agentReviewersOf } from "../../config/reviewStages.js";
import { seatAgentIds } from "../../config/seats.js";
import type { HailConfig, RepoConfig } from "../../config/types.js";
import { canRun, JOB_KINDS, JOB_NEEDS } from "../../core/types.js";
import type { JobKind, JobNeed } from "../../core/types.js";
import { formatDuration, parseDuration } from "../../util/duration.js";
import { conflictRole } from "./conflictRole.js";
import { ComposeError } from "./runtime.js";
import { servedRepos } from "./startChecks.js";

/** The longest a job without a workspace is expected to take. */
export const SHORT_JOB_MS = 60_000;
/**
 * What a job with a workspace may need besides the commands that have a
 * limit of their own: checking out, measuring, the host's own git, posting
 * the result and cleaning up.
 */
export const JOB_MARGIN_MS = 15 * 60_000;
/** What a worker may need between the start of its process and its first claim. */
export const START_MARGIN_MS = 60_000;
/** Agent runs in one job: the turn itself, and one to repair an answer that cannot be read. */
const AGENT_RUNS = 2;

/** How long this process may run, counted from its start. */
export interface TimeLimit {
  readonly startedAt: Date;
  readonly limitMs: number;
}

type Command = { readonly timeout: string };
const total = (commands: readonly Command[]): number =>
  commands.reduce((sum, { timeout }) => sum + parseDuration(timeout), 0);
const longest = (commands: readonly Command[]): number =>
  Math.max(0, ...commands.map(({ timeout }) => parseDuration(timeout)));

/** Two runs of the slowest agent a role may use. */
function agentTime(
  config: HailConfig,
  role: Parameters<typeof seatAgentIds>[0] | undefined,
): number {
  if (role === undefined) return 0;
  return AGENT_RUNS * longest(seatAgentIds(role).flatMap((id) => config.agents[id] ?? []));
}

/** What the commands with a limit of their own can add up to in one job of this kind. */
function commandTime(config: HailConfig, repo: RepoConfig, kind: JobKind): number {
  switch (kind) {
    case "run.internal-review":
      return repo.review.internal === "off" ? 0 : agentTime(config, repo.roles.review);
    case "run.fixer": {
      if (!repo.fix.enabled) return 0;
      const { setup, commands, claim_tests: tests, recheck_timeout: again } = repo.checks;
      // A failed command runs again, and then without the fix: the limit holds for each.
      const rechecked =
        repo.fix.verify_checks && commands.length > 0 ? 2 * parseDuration(again) : 0;
      const checks = total(setup) + total(commands) + rechecked;
      // After the checks, one claimed test with the fix and without it.
      const claimed = tests.length === 0 ? 0 : 2 * (total(setup) + longest(tests));
      // And the setup in the agent's own checkout, before it starts.
      const prepared = repo.fix.verify_checks ? total(setup) : 0;
      return agentTime(config, repo.roles.fix) + prepared + checks + claimed;
    }
    case "run.update-branch":
      return repo.sync.policy === "merge-base" ? total(repo.sync.lockfiles) : 0;
    case "run.resolve-conflict": {
      const settles = conflictRole(repo);
      if (settles === null) return 0;
      const { setup, commands, recheck_timeout: again } = repo.checks;
      const checked = repo.fix.verify_checks && commands.length > 0;
      // As for a fix, a failed command runs again, and then on the base branch.
      const checks = checked ? total(setup) + total(commands) + 2 * parseDuration(again) : 0;
      // The lockfiles are rebuilt once: by the merge, or after the agent.
      return total(repo.sync.lockfiles) + agentTime(config, settles) + checks;
    }
    case "run.build-look": {
      const { build, checks, roles } = repo;
      if (!build.enabled) return 0;
      const { setup, commands, claim_tests: tests, recheck_timeout: again } = checks;
      const tried = commands.length > 0 ? 2 * parseDuration(again) : 0;
      const claimed = tests.length === 0 ? 0 : 2 * (total(setup) + longest(tests));
      const checked = total(setup) + total(commands) + tried + claimed;
      // One job plans or builds. A build corrects itself in the same job.
      const built = agentTime(config, roles.build ?? roles.fix) + checked;
      return Math.max(
        agentTime(config, roles.plan ?? roles.review),
        total(setup) + (1 + build.corrections) * built,
      );
    }
    case "run.external-agent":
      // One job is one review by one of them.
      return Math.max(
        0,
        ...agentReviewersOf(config, repo).map((id) => {
          const reviewer = config.reviewers[id];
          return agentTime(config, reviewer?.type === "agent" ? reviewer : undefined);
        }),
      );
    case "run.scan":
      // Every audit runs on the head and on the commit the branch started from.
      return (
        2 *
        total(
          repo.security.vulnerabilities.sources.flatMap((source) =>
            source.type === "command" ? [source] : [],
          ),
        )
      );
    default:
      return 0;
  }
}

/**
 * The longest a job of each kind is expected to take with this configuration,
 * in milliseconds. Pure. It assumes every command runs into its own limit.
 *
 * A fix job counts as one round. Before a correction it asks whether one more
 * fits ({@link ClaimWindow.fits}).
 *
 * Not counted: a second agent that takes over because the first one's
 * allowance ran out, a second command that fails in the same round, claimed
 * tests after the first, and a second lockfile that one entry of
 * `sync.lockfiles` names. A job that takes longer for such a reason and is cut off by the host loses what its agent did:
 * its lease runs out, another worker starts it again, and the claim counts
 * towards the limit of claims that nobody gave back.
 */
export function jobBounds(config: HailConfig): ReadonlyMap<JobKind, number> {
  const repos = servedRepos(config).flatMap((slug) => config.repos[slug] ?? []);
  return new Map(
    JOB_KINDS.map((kind) => {
      if (JOB_NEEDS[kind].length === 0) return [kind, SHORT_JOB_MS];
      const commands = repos.map((repo) => commandTime(config, repo, kind));
      return [kind, JOB_MARGIN_MS + Math.max(0, ...commands)];
    }),
  );
}

/** What a worker with a time limit may still claim. */
export interface ClaimWindow {
  /** When the host ends this process. */
  readonly endsAt: Date;
  /** After this time not even the shortest job fits. */
  readonly claimUntil: Date;
  /** The kinds that no longer fit at `now`. */
  excluded(now: Date): JobKind[];
  /**
   * Whether a job of this kind that starts at `now` still fits. A fix job asks
   * it again before each correction round, which takes no longer than a whole
   * job. So a job that is given back for want of time is of a kind this
   * worker no longer claims, and it cannot take the same job again.
   */
  fits(kind: JobKind, now: Date): boolean;
}

const minutes = (ms: number): string => formatDuration(Math.ceil(ms / 60_000) * 60_000);

/**
 * The claims a worker with a time limit may make. Pure.
 *
 * Invariant: every kind the worker offers fits at least right after the
 * start. A kind that never fits would wait in the queue for ever and nobody
 * would know, so the worker refuses to start instead.
 *
 * @throws {ComposeError} naming the kinds, the time they need and the settings.
 */
export function claimWindow(
  config: HailConfig,
  capabilities: ReadonlySet<JobNeed>,
  { startedAt, limitMs }: TimeLimit,
): ClaimWindow {
  const bounds = [...jobBounds(config)].filter(([kind]) => canRun(kind, capabilities));
  const tooLong = bounds.filter(([, bound]) => START_MARGIN_MS + bound > limitMs);
  if (tooLong.length > 0) {
    const needed = START_MARGIN_MS + Math.max(...tooLong.map(([, bound]) => bound));
    throw new ComposeError(
      `--time-limit is too short for ${tooLong.map(([kind]) => kind).join(", ")}: with this ` +
        `configuration it must be at least ${minutes(needed)}. ` +
        (capabilities.size === 0
          ? "Give this worker more time"
          : "Give this worker more time, lower the timeouts (agents.*.timeout, checks, " +
            "security.vulnerabilities.sources), or start it with --capabilities short and run agent jobs elsewhere"),
    );
  }
  const endsAt = startedAt.getTime() + limitMs;
  const tooLate = (bound: number, now: Date): boolean => now.getTime() + bound > endsAt;
  return {
    endsAt: new Date(endsAt),
    claimUntil: new Date(endsAt - Math.min(...bounds.map(([, bound]) => bound))),
    excluded: (now) => bounds.filter(([, bound]) => tooLate(bound, now)).map(([kind]) => kind),
    fits: (kind, now) => bounds.some(([known, bound]) => known === kind && !tooLate(bound, now)),
  };
}
