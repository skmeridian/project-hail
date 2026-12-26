import type { RepoConfig } from "../../config/types.js";
import type { LoopLimitsConfig } from "../../pipeline/limits/loopTypes.js";
import { DEFAULT_NO_PROGRESS } from "../../pipeline/limits/progress.js";
import { DEFAULT_LOCKFILES } from "../../pipeline/limits/sizeTypes.js";
import { parseDuration } from "../../util/duration.js";
import type { LockfileRegeneration } from "../../workspace/types.js";

/** The lower of the limit and its older spelling, when the older spelling is set. An alias can only tighten. */
function tighter<T extends { readonly max: number }>(limit: T, older: number | undefined): T {
  return older === undefined ? limit : { ...limit, max: Math.min(limit.max, older) };
}

/**
 * The lockfiles of a repository: those of `sync.lockfiles` with their
 * command, then those of `limits.lockfiles` and every file Hail knows to be
 * one. The first match decides. An agent merges none of them as text; without
 * a command a person is asked.
 *
 * `programs` holds the full path of each program that may be started. A
 * command whose program is not in it is left out, so no program is ever
 * looked up in a directory that holds files of a pull request.
 */
export function toLockfileRules(
  { sync, limits }: RepoConfig,
  programs: ReadonlyMap<string, string>,
): LockfileRegeneration[] {
  const known = [...(limits.lockfiles ?? []), ...DEFAULT_LOCKFILES];
  return [
    ...sync.lockfiles.map(({ path, regenerate: [name = "", ...args], timeout }) => {
      const program = programs.get(name);
      return program === undefined
        ? { lockfile: path }
        : { lockfile: path, command: [program, ...args], timeoutMs: parseDuration(timeout) };
    }),
    ...known.map(({ lockfile }) => ({ lockfile })),
  ];
}

/**
 * The size limits and loop bounds of one repository, for the loop governor
 * (`decideLoop`) and the size measure (`measureChange`).
 *
 * The older keys `review.max_rounds`, `review.max_repeated_findings` and
 * `fix.max_changed_lines` still load. When one is set, the lower of it and
 * its `limits` counterpart applies, so an old file is never made looser by
 * a new default.
 *
 * Invariant: every number comes from a schema that refuses zero and
 * anything above the limit's hard ceiling, so nothing mapped here is
 * unbounded. The `extend` command word is the operator's configured tag.
 */
export function toLoopLimits(repo: RepoConfig): LoopLimitsConfig {
  const { limits, review, fix } = repo;
  const older = review.max_repeated_findings;
  const repeated = limits.no_progress.max_repeated_findings;
  return {
    size: {
      lockfiles: limits.lockfiles ?? DEFAULT_LOCKFILES,
      excludedPaths: limits.excluded_paths,
      pr: { maxChangedLines: limits.pr.max_changed_lines, maxFiles: limits.pr.max_files },
      file: { maxLines: limits.file.max_lines },
      fix: {
        maxChangedLinesPerRound: tighter(
          limits.fix.max_changed_lines_per_round,
          fix.max_changed_lines,
        ),
        maxGrowth: {
          percent: limits.fix.max_growth.percent,
          floorLines: limits.fix.max_growth.floor_lines,
          maxLines: limits.fix.max_growth.max_lines,
          action: limits.fix.max_growth.action,
        },
      },
    },
    rounds: {
      review: {
        perHead: limits.review.max_rounds_per_head,
        perPr: tighter(limits.review.max_rounds_per_pr, review.max_rounds),
      },
      fix: { perHead: limits.fix.max_rounds_per_head, perPr: limits.fix.max_rounds_per_pr },
      external: {
        perHead: limits.external.max_rounds_per_head,
        perPr: limits.external.max_rounds_per_pr,
      },
      update: {
        perFile: limits.update.max_attempts_per_file,
        perPr: limits.update.max_rounds_per_pr,
      },
    },
    unanswered: {
      perHead: limits.external.max_unanswered_per_head,
      perPr: limits.external.max_unanswered_per_pr,
    },
    maxElapsedMs: {
      max: parseDuration(limits.max_elapsed.max),
      action: limits.max_elapsed.action,
    },
    noProgress: {
      maxRepeatedFindings: older === undefined ? repeated : Math.min(repeated, older),
      stalledRounds: limits.no_progress.stalled_rounds,
      flipFlopRounds: limits.no_progress.flip_flop_rounds,
      lineWindow: DEFAULT_NO_PROGRESS.lineWindow,
      action: limits.no_progress.action,
    },
    parkTimeoutMs: parseDuration(limits.park_timeout),
    extendCommand: repo.commands.extend,
  };
}
