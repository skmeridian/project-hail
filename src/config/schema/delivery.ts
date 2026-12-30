import { z } from "zod";

import { tryParseDuration } from "../../util/duration.js";
import {
  argv,
  count,
  duration,
  glob,
  globs,
  namedCommand,
  positiveInt,
  size,
  text,
} from "./primitives.js";

/** With less, everybody in front would lose the turn at once, with a comment each. */
const SHORTEST_TURN_MS = 60_000;

/** The check Hail publishes for its reviews, so that branch protection can require it. */
const publish = z
  .strictObject({
    enabled: z.boolean().default(false),
    review: text.default("hail/review"),
    /**
     * The name of a second check: the reviews passed at this commit and nobody holds the pull
     * request. For a merger that is not Hail. Omitted: not published.
     */
    clear: text.optional(),
  })
  .prefault({});

/** Automatic re-runs of failed checks, decided by rule. */
const rerun = z
  .strictObject({
    /** Re-runs of a check that failed for an infrastructure reason, was cancelled or timed out. */
    infrastructure: count.default(2),
    /** Checks known to be flaky; each is re-run once before it counts as a failure. */
    flaky: globs.default([]),
  })
  .prefault({});

/**
 * A required check: a name or glob, bound by `source` to the account or app
 * that must have reported it. Without `source` it is never satisfied, because
 * anything able to post a status could use that name.
 */
const requiredCheck = z.union([glob, z.strictObject({ name: glob, source: text })], {
  error: "must be a check name or { name, source }",
});

/**
 * How to run ONE test, named by file and name, and get a report of it in a
 * file. The host fills the placeholders; the first entry whose `files` match
 * the test's file is used.
 */
const claimTest = z
  .strictObject({
    files: globs.min(1),
    run: argv,
    report: z.enum(["junit", "jest-json"]),
    timeout: duration.default("10m"),
  })
  .refine(({ run }) => run[0]?.includes("{") !== true, {
    message: "run must start with a fixed program",
  })
  .refine(
    ({ run }) => {
      const text = run.slice(1).join(" ");
      return (
        ["{file}", "{report}"].every((part) => text.includes(part)) &&
        /\{name(?:_pattern)?\}/u.test(text)
      );
    },
    { message: "run must contain {file}, {report} and either {name} or {name_pattern}" },
  );

/**
 * A command that checks a fix. With `report` the host puts the path of a file
 * in place of `{report}` and reads there which tests ran and how each ended.
 */
const checkCommand = z
  .strictObject({ ...namedCommand.shape, report: z.enum(["junit", "jest-json"]).optional() })
  .refine(
    ({ run, report }) => (report !== undefined) === run.slice(1).join(" ").includes("{report}"),
    {
      message: "{report} in run and the format in report belong together: give both or neither",
    },
  );

/**
 * Checks: which must be green, how long to wait, and what the host runs
 * itself. A required check that never reported is missing, and missing is
 * not green.
 */
export const checks = z
  .strictObject({
    /** Check names or globs required in addition to the forge's own required checks. */
    required: z.array(requiredCheck).default([]),
    /** Checks that never block, even when the forge requires them. */
    ignore: globs.default([]),
    /** Read the forge's branch protection for its required checks, where it can be read. */
    use_branch_protection: z.boolean().default(true),
    /** Treat a head with no required check at all as green. Off by default. */
    allow_no_checks: z.boolean().default(false),
    /** Count a required check that was skipped as green. Off by default: skipped is not success. */
    skipped_passes: z.boolean().default(false),
    /**
     * Required checks, by exact name, that run only in the merge queue and are
     * skipped on a pull request. With a queue, a skipped one still lets the
     * checks prove a pull request that Hail built. It does not make it green:
     * that is `skipped_passes`.
     */
    queue_only: z.array(z.string().min(1).max(200)).max(50).default([]),
    /** How long a thread waits for pending checks before it stops with one notice. */
    wait_timeout: duration.default("1h"),
    rerun,
    /** The most log text of a failing check handed to the fixer. */
    failure_log_limit: size.default("32KB"),
    publish,
    /** Commands the host runs once in a fresh workspace, such as installing dependencies. */
    setup: z.array(namedCommand).default([]),
    /** Commands the host runs to verify a fix before pushing, such as lint and tests. */
    commands: z.array(checkCommand).default([]),
    /** The most time for running a failed command again, and once more for running it without the fix; each with its setup. */
    recheck_timeout: duration.default("30m"),
    /** What to do with a good fix when only tests fail that fail without it too: push it, or wait for a person. */
    known_failures: z.enum(["wait", "push"]).default("push"),
    /** How the host runs the one test a fix claim names. Without a matching entry a claim stays unproven. */
    claim_tests: z.array(claimTest).default([]),
  })
  .prefault({});

/** How the merge is written. */
export const MERGE_STRATEGIES = ["squash", "merge", "rebase", "fast-forward"] as const;

/** Who performs the merge and how. */
export const MERGE_MODES = ["direct", "auto-merge", "queue", "manual", "dry-run"] as const;

/** Placeholders a commit template may use. */
export const MERGE_TEMPLATE_FIELDS = ["number", "repo", "title", "author", "head_sha"] as const;

const template = z
  .string()
  .min(1)
  .refine(
    (value) =>
      [...value.matchAll(/\{([^{}]*)\}/gu)].every((match) =>
        (MERGE_TEMPLATE_FIELDS as readonly string[]).includes(match[1] ?? ""),
      ),
    `may only use the placeholders ${MERGE_TEMPLATE_FIELDS.map((name) => `{${name}}`).join(", ")}`,
  );

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const clockTime = z
  .string()
  .regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u, 'must be a time such as "09:30"');

/** A weekly period in which merging is allowed. `to` earlier than `from` runs past midnight. */
const window = z.strictObject({
  days: z.array(z.enum(DAYS)).min(1),
  from: clockTime,
  to: clockTime,
});

/** A period in which nothing merges. */
const freeze = z
  .strictObject({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    reason: text,
  })
  .refine((value) => Date.parse(value.from) < Date.parse(value.to), {
    message: "from must be before to",
  });

/** The merge: the single most guarded side effect. */
export const merge = z
  .strictObject({
    strategy: z.enum(MERGE_STRATEGIES).default("squash"),
    /**
     * `direct`: merge through the API with the expected head. `auto-merge`:
     * arm the forge's own auto-merge. `queue`: use the forge's merge queue.
     * `manual`: only mark the pull request ready; a human merges. `dry-run`:
     * log what would happen.
     */
    mode: z.enum(MERGE_MODES).default("direct"),
    /**
     * Merge on a forge that cannot bind a merge to a commit itself, where the
     * adapter re-reads the head immediately before and verifies after. Weaker
     * than a native guard, so opt-in; without it such a forge refuses to merge.
     */
    allow_emulated_head_guard: z.boolean().default(false),
    /**
     * Merge while no review stage is `required`. Required to be true when
     * neither `review.internal` nor `review.external` is `required` (an
     * `advisory` review blocks nothing) and `mode` is not `manual` or
     * `dry-run`; otherwise the configuration does not load.
     */
    allow_unreviewed: z.boolean().default(false),
    /** Commit title and body. Omitted: the pull request's title when it is trusted, and the head commit. */
    title_template: template.optional(),
    body_template: template.optional(),
    co_author_trailers: z.boolean().default(true),
    /** Branches Hail merges into besides the default branch, by exact name. A pull request on any other one is reviewed and not merged. */
    base_branches: z.array(text).default([]),
    /** Delete the head branch after the merge. Never the default branch, nor one that another open pull request uses. */
    delete_branch: z.boolean().default(false),
    /** Names or globs of branches `delete_branch` never deletes. */
    protected_branches: globs.default([]),
    /** Label that marks a pull request ready in `manual` mode. */
    ready_label: text.optional(),
    /** When merging is allowed. Empty: always. */
    windows: z.array(window).default([]),
    /** IANA time zone the windows are in. */
    timezone: text.default("UTC"),
    freeze: z.array(freeze).default([]),
    /** Close issues the pull request says it resolves. */
    close_linked_issues: z.boolean().default(false),
    /**
     * `block`: a merge of the base that plainly left out a change of the base
     * refuses the merge. `report`: the same finding is said once and stops
     * nothing. A guess never blocks. Lockfiles are left out of the comparison.
     */
    lost_base_changes: z.enum(["block", "report"]).default("block"),
    /**
     * When true, accepting a lost change counts only from somebody who is
     * neither the author of the pull request nor an author or committer of
     * the merge commit. When one of those accounts cannot be read, it does
     * not count.
     */
    lost_base_changes_second_person: z.boolean().default(false),
    /** Post one notice when the default branch goes red after a merge. Hail never reverts by itself. */
    notify_on_red_default_branch: z.boolean().default(false),
  })
  .prefault({});

/** A lockfile is regenerated by a command, never merged as text. */
const lockfile = z.strictObject({
  path: glob,
  regenerate: argv,
  timeout: duration.default("10m"),
});

/**
 * Base drift. An update is always a merge of the base into the head: never a
 * rebase, never a force-push.
 */
export const sync = z
  .strictObject({
    /** `merge-base`: the host updates the branch. `require-human`: one notice asks a human. `never`: leave it. */
    policy: z.enum(["merge-base", "require-human", "never"]).default("merge-base"),
    /** The head must contain the base tip before a merge. */
    require_up_to_date: z.boolean().default(false),
    /** Hand a real content conflict to the `resolve` role. */
    resolve_conflicts: z.boolean().default(true),
    max_attempts: count.default(3),
    backoff: duration.default("10m"),
    lockfiles: z.array(lockfile).default([]),
  })
  .prefault({});

/** How much of one repository's queue may run at a time, over all workers, and in which order pull requests merge. */
export const queue = z
  .strictObject({
    /**
     * Pull requests with heavy work under way at the same time: an agent run,
     * a security scan or measuring. Open pull requests that wait for something
     * do not count.
     */
    max_working: positiveInt.default(4),
    /** Background jobs (bringing branches up to date, reconciling) at the same time. */
    max_sync: positiveInt.default(1),
    /**
     * Pull requests for the same base branch take turns to merge and to be
     * brought up to date, the one that was ready first goes first. `overlap`:
     * those that change the same file. `serial`: all. `off`: none.
     */
    conflict_order: z.enum(["off", "overlap", "serial"]).default("overlap"),
    /** Longest time one pull request holds others back, from when its turn came. */
    conflict_wait: duration
      .refine((value) => (tryParseDuration(value) ?? 0) >= SHORTEST_TURN_MS, {
        message: "must be at least 1m; to switch the merge order off, set conflict_order: off",
      })
      .default("1h"),
    /** Files that do not count as shared, for example a changelog everybody adds lines to. */
    conflict_ignore: globs.default([]),
  })
  .prefault({});
