import { z } from "zod";
import { staffing } from "./agents.js";
import { boundedCount } from "./limits.js";
import {
  account,
  count,
  duration,
  glob,
  globs,
  id,
  pattern,
  positiveInt,
  size,
  tag,
  text,
  tryParseSize,
} from "./primitives.js";
import { fillHead } from "../../util/headPlaceholder.js";
import { DEFAULT_HOLD_WORD } from "../../util/holdTag.js";
import { isLineAnchored } from "../../util/lineAnchor.js";
import { isRepoFilePath } from "../../util/repoFilePath.js";
import { DEFAULT_HARNESS_PATHS, DEFAULT_TEST_PATHS } from "../../util/testPaths.js";

/**
 * `require`: never the same agent. `prefer`: another agent when one can run
 * now, else the same one. `off`: no rule. The older booleans still read:
 * `true` as `require`, `false` as `off`.
 */
const independence = z.union([
  z.enum(["require", "prefer", "off"]),
  z.boolean().transform((value): "require" | "off" => (value ? "require" : "off")),
]);

/**
 * Who is trusted. `maintainers` has no default on purpose: Hail refuses to
 * start for a repository without an explicit allowlist.
 */
export const trust = z
  .strictObject({
    /** Accounts (by stable id) whose pull requests Hail may act on and whose comments are instructions. */
    maintainers: z.array(account).min(1).optional(),
    /** Accounts (by stable id) that may issue command tags. Omitted: the maintainers. */
    command_authors: z.array(account).min(1).optional(),
    /**
     * Other bots, by stable id, whose pull requests Hail may work on in shadow
     * mode after a trusted person opts each one in. Empty: nothing changes.
     * The account holds no role and its text is trusted nowhere.
     */
    bot_authors: z.array(account).default([]),
    /** Whose pull request body is trusted: the last editor's, the author's, or nobody's. */
    body_trust: z.enum(["last-editor", "author", "none"]).default("last-editor"),
  })
  .prefault({});

/**
 * The words that start and stop Hail in a comment, in every mode: `off` always
 * stops it, `on` gives consent with `command` and lifts an `off` elsewhere.
 */
const words = { on: tag.default("bot:on"), off: tag.default("bot:off") };

/**
 * How a human opts a pull request in. `auto` picks `label` where the forge
 * has pull request labels and `reviewer` elsewhere. Whatever the mode,
 * consent is read fresh before every side effect and fails closed.
 */
export const consent = z
  .discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("auto"), label: text.default("bot"), ...words }),
    z.strictObject({ mode: z.literal("label"), label: text.default("bot"), ...words }),
    z.strictObject({ mode: z.literal("reviewer"), ...words }),
    z.strictObject({ mode: z.literal("command"), ...words }),
    z.strictObject({ mode: z.literal("branch"), pattern: glob, ...words }),
  ])
  .prefault({ mode: "auto" });

/** The largest rules file that may be allowed: it is sent with every run of every agent. */
const MAX_INSTRUCTIONS_BYTES = 256 * 1024;

/**
 * The repository's own rules for changes, given to the agents that review and
 * fix. They guide an agent; nothing Hail decides by itself reads them.
 */
export const instructions = z
  .strictObject({
    /** A text file of the repository, such as `AGENTS.md`, read from a branch Hail merges into, never from the head. Omitted: none. */
    file: text
      .refine(isRepoFilePath, "must be the path of a file inside the repository, with /")
      .optional(),
    /** A larger file is not used and not cut; the review says so. */
    max_size: size
      .refine((value) => (tryParseSize(value) ?? 0) <= MAX_INSTRUCTIONS_BYTES, "is at most 256KB")
      .default("32KB"),
  })
  .prefault({});

/** Command words. Tags are plain text in comments, so they work on every forge. */
export const commands = z
  .strictObject({
    fix: tag.default("bot:fix"),
    review: tag.default("bot:review"),
    /** Asks for one more automatic attempt after a stop at the current head. */
    retry: tag.default("bot:retry"),
    /** Raises one limit once for this pull request, after a stop or park at a limit. */
    extend: tag.default("bot:extend"),
    /** Approves a risky change at the current head, where the forge has no commit-bound approval. */
    approve: tag.default("bot:approve"),
    /** On an issue: answers a question of Hail. The words after it are the answer, and Hail plans again with it. */
    answer: tag.default("bot:answer"),
    /** Waives one optional rule for this pull request at the current head: the tag, then the rule id. */
    waive: tag.default("bot:waive"),
    /** Holds a merge, in the description or a comment. The default words hold as well after a rename. */
    hold: tag.default(DEFAULT_HOLD_WORD),
    /** Whether `bot:hold` and `bot:hold-merge` hold beside a renamed `hold`. False only with a word of one's own. */
    default_hold_words: z.boolean().default(true),
    /** Lifts a hold that a comment placed. Only this word does. */
    unhold: tag.default("bot:unhold"),
    /** Clears a review that requests changes: the tag, then the id of the review, or `account:` and an account id. */
    clear_review: tag.default("bot:clear-review"),
    /**
     * Accepts that named paths of one merge of the base were left out, or that
     * the merge could not be compared: the tag, the merge commit, the paths,
     * then ` -- ` and a reason.
     */
    accept_base_loss: tag.default("bot:accept-base-loss"),
    /** Body marker that demands evidence from the fixer. */
    require_evidence: tag.default("bot:require-evidence"),
  })
  .prefault({});

/** The hidden markers Hail writes, so an installation can coexist with, or take over from, another bot. */
export const markers = z
  .strictObject({
    /** Prefix (namespace) of the markers Hail writes. */
    prefix: id.default("hail"),
    /** Older prefixes that are still read, never written. */
    read_prefixes: z.array(id).default([]),
  })
  .prefault({});

/**
 * Who is mentioned when Hail stops and needs an answer. Nobody by default.
 * Names are written without the `@`; which form fits depends on the
 * repository's code host (`src/util/mentions.ts`).
 */
export const mentions = z
  .strictObject({
    people: z.array(text).max(10).default([]),
    /** Teams, or groups on GitLab. Only where the code host has a way to mention one. */
    teams: z.array(text).max(10).default([]),
  })
  .prefault({});

/** Severities a finding may carry. Mirrors `Severity` in the pipeline contract. */
export const SEVERITIES = ["BLOCKER", "MAJOR", "MINOR"] as const;

/**
 * Whether a review stage runs and whether its verdict blocks a merge.
 * `required`: it runs and the gate needs its pass. `advisory`: it runs and
 * its verdict is posted, but does not block. `off`: it never runs and no
 * model or reviewer is called.
 */
export const REVIEW_STAGE_MODES = ["required", "advisory", "off"] as const;

/** The internal review by an agent in the read-only profile, and which review stages run. */
export const review = z
  .strictObject({
    /** The internal (agent) review stage. Omitted: `required`, or `off` when `enabled` is false. */
    internal: z.enum(REVIEW_STAGE_MODES).optional(),
    /** The external review stage. Omitted: `required` when `external_review.reviewers` names a reviewer, else `off`. */
    external: z.enum(REVIEW_STAGE_MODES).optional(),
    /** Older spelling of `internal`: true is `required`, false is `off`. */
    enabled: z.boolean().default(true),
    /** Re-review only the diff since the last reviewed head plus open findings. */
    incremental: z.boolean().default(true),
    /** With `incremental`, still review the whole pull request every N rounds. The last review before a merge is always whole. */
    full_every_rounds: positiveInt.default(3),
    /** Older spelling of `limits.no_progress.max_repeated_findings`. When set, the lower of the two applies. */
    max_repeated_findings: boundedCount("no_progress.max_repeated_findings").optional(),
    /** Older spelling of `limits.review.max_rounds_per_pr.max`. When set, the lower of the two applies. */
    max_rounds: boundedCount("review.max_rounds_per_pr").optional(),
    /** Re-runs when a run produced no valid result block. No block means the step did not happen. */
    max_unusable_results: count.default(2),
    /** Findings of these severities send the pull request to the fixer. */
    blocking_severities: z.array(z.enum(SEVERITIES)).min(1).default(["BLOCKER", "MAJOR"]),
    /** Finding categories the reviewer may use. */
    categories: z.array(id).min(1).default(["security", "data-loss", "correctness", "ci-gate"]),
    /** When every changed file matches, no model is called and the review passes by rule. */
    skip_paths: globs.default([]),
    /** Whether the reviewer may be the agent that wrote the change under review. */
    distinct_from_fixer: independence.prefault("require"),
    /** Upper bound on the diff handed to the reviewer; beyond it the prompt says what was cut. */
    max_diff_size: size.default("256KB"),
    /**
     * When the base branch changed files of the pull request since the two parted, the reviewer
     * also gets the base's diffs of them and is asked whether the change is still needed.
     */
    base_changes: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** Files shown; the others are only named. */
        max_files: count.default(20),
        /** Lines of those diffs in all, the hunks nearest to the pull request's own first. */
        max_lines: count.default(200),
      })
      .prefault({}),
  })
  .prefault({});

/** The fixer: an agent that commits locally; the host verifies and pushes. */
export const fix = z
  .strictObject({
    enabled: z.boolean().default(true),
    /** Whether the fixer may be the agent that raised the findings it answers. */
    distinct_from_reviewer: independence.prefault("prefer"),
    /** Automatic retries after a failed fixer run, counted per head: a new head starts again. */
    auto_retry: count.default(1),
    /** Whether a read-only step runs before the fixer. Off: the fixer is not preceded by that call. */
    decide_first: z.boolean().default(false),
    /** Model names that step may run with, at most 32. Required when `decide_first` is true. */
    decide_first_models: z.array(text).max(32, "must name at most 32 models").default([]),
    /** Time limit of that step, in minutes. */
    decide_first_minutes: z
      .int()
      .min(1, "must be from 1 to 120 minutes")
      .max(120, "must be from 1 to 120 minutes")
      .default(10),
    /** Start the fixer when a person who may use the fix command requests changes, once per review. */
    on_change_request: z.boolean().default(false),
    /** How many failures of another program's merge queue the fixer works on, over the life of a pull request. */
    max_queue_repairs: z.int().min(1).max(10).default(2),
    /** Run the repository's check commands on the host before pushing, and refuse the push when they fail. */
    verify_checks: z.boolean().default(true),
    /**
     * Paths a fixer commit may never touch; a commit that does is not pushed. The default is what
     * tells git how to read, compare and merge the other files. A list of your own replaces it.
     */
    protected_paths: globs.default([".gitattributes", ".gitmodules"]),
    /** Where tests live. A fixer commit that deletes one, disables one or removes lines from one is not pushed; a human decides. */
    test_paths: globs.default([...DEFAULT_TEST_PATHS]),
    /** What decides which tests run and how. A fixer commit that touches it is not pushed; a human decides. */
    harness_paths: globs.default([...DEFAULT_HARNESS_PATHS]),
    /** Lets the fixer do what normally needs a human: change `harness_paths`, or what an existing test expects. */
    allow: z.array(z.enum(["harness-changes", "test-changes", "test-helpers"])).default([]),
    /** Older spelling of `limits.fix.max_changed_lines_per_round.max`. When set, the lower of the two applies. */
    max_changed_lines: boundedCount("fix.max_changed_lines_per_round").optional(),
  })
  .prefault({});

/**
 * Who reported a check, as the forge adapters write it (`CheckRun.sourceId`):
 * `app:<id>`, `app:<id>:workflow:<path>` for a check of a workflow file, or
 * `user:<id>` for a status an account posted. Always the stable id: anyone
 * can report a check under any name.
 */
export const CHECK_SOURCE_ID =
  /^(?:app:[0-9]+(?::workflow:\S(?:.*\S)?)?|user:(?:[0-9]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))$/u;

const checkSource = z
  .string()
  .regex(
    CHECK_SOURCE_ID,
    "must be the stable id of the producer: app:<id>, app:<id>:workflow:<path> or user:<id>, never a name",
  );

/**
 * The comment that asks a reviewer. A bare mention is refused: some services
 * take it as a request to change code, not to review it, so the comment must
 * say what is wanted. `{head}` and punctuation are not a command.
 */
const summonComment = z
  .string()
  .min(1)
  .refine((comment) => {
    const words = fillHead(comment, " ").split(/\s+/u);
    const command = words.some((word) => !word.startsWith("@") && /[\p{L}\p{N}]/u.test(word));
    return command || !words.some((word) => word.startsWith("@"));
  }, "only mentions an account and names no command: some services take a bare mention as a request to change code. Add the maker's review command after it");

const BARE_COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** Whether the source is valid; `pattern` reports one that is not. */
function compiles(source: string): boolean {
  try {
    new RegExp(source, "u");
    return true;
  } catch {
    return false;
  }
}

/** How many capture groups a valid regular expression has. */
const groupsIn = (source: string): number =>
  (new RegExp(`${source}|`, "u").exec("")?.length ?? 1) - 1;

/**
 * Where a reviewer names the commit it reviewed. The capture group is what is
 * compared with the head, so there is exactly one. The pattern must hold some
 * of the reviewer's own wording: one that matches a bare commit id would take
 * any link or number in an answer for the reviewed commit. It holds only from
 * the start of a line, so the same words inside other text do not count.
 */
const commitPattern = pattern
  .refine((source) => source.length <= 500, "must be at most 500 characters")
  .refine(
    (source) => !compiles(source) || groupsIn(source) === 1,
    "must have exactly one capture group, around the commit id; write other groups as (?:...)",
  )
  .refine(
    (source) => !compiles(source) || !new RegExp(source, "iu").test(BARE_COMMIT),
    "matches a commit id without any words around it, so any link or number could pass for the reviewed commit; add the reviewer's own wording, such as ^Reviewed commit:\\s*([0-9a-f]{7,64})",
  )
  .refine(
    (source) => !compiles(source) || isLineAnchored(source),
    "must match from the start of a line, or a sentence quoted inside other text could pass for the reviewer's own; begin with ^ and then at least one whole word of the reviewer's own (a space, a mark or \\b after it), with nothing but spaces or marks such as \\*\\* in between, and put alternatives in a group (?:...); the words and the commit have to stand on one line",
  );

const requests = {
  /** Requests per head before the host stops with one notice. */
  max_summons_per_head: positiveInt.default(3),
  /** Time without any answer before the reviewer counts as silent. Omitted: never. */
  silence: duration.optional(),
};

const reviewerPolicy = {
  /** The vendor or model family behind the reviewer, in the operator's own words. Only compared, by `hail config check`. */
  family: text.optional(),
  ...requests,
  summon_identity: z.enum(["bot", "operator"]).default("bot"),
  /** The reviewer reviews every push by itself, so no summon is posted. */
  auto_reviews_on_push: z.boolean().default(false),
  /**
   * Meant to accept an approval that names no commit when it came after the head was pushed.
   * Without effect until an adapter reports when a pull request last came to its head.
   */
  allow_time_bound_approval: z.boolean().default(false),
};

/**
 * One external reviewer. Four kinds: an account whose comments follow
 * recognisable patterns, an account that leaves native reviews, a required
 * status check, and an agent that Hail runs itself, read-only.
 */
export const reviewer = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("comment-pattern"),
    /** The reviewer's accounts, by stable id. A verdict is trusted by account identity, never by login. */
    accounts: z.array(account).min(1),
    /** Wording that means "no findings". Omitted: this reviewer can raise findings but never approve. */
    approve_pattern: pattern.optional(),
    /**
     * The reviewer's own words around the commit it reviewed, with the commit as the one capture
     * group. Omitted: a written approval names no commit, and a finding always stands.
     */
    commit_pattern: commitPattern.optional(),
    changes_pattern: pattern.optional(),
    decline_pattern: pattern.optional(),
    /** The comment that asks for a review. `{head}` is replaced by the commit id. */
    summon_comment: summonComment.optional(),
    /** `none` posts the comment with nothing added, for a reviewer that reads any text after its command as an instruction. */
    summon_marker: z.enum(["hidden", "none"]).default("hidden"),
    ...reviewerPolicy,
  }),
  z.strictObject({
    type: z.literal("native-review"),
    /** The reviewer's accounts, by stable id. A verdict is trusted by account identity, never by login. */
    accounts: z.array(account).min(1),
    ...reviewerPolicy,
  }),
  z.strictObject({
    type: z.literal("status-check"),
    /** The exact name of the check. */
    check: text,
    /** Who must have reported it. The same name from any other producer is ignored. */
    source: checkSource,
    ...reviewerPolicy,
  }),
  z.strictObject({
    type: z.literal("agent"),
    ...staffing,
    ...requests,
    /** Whether the agent may be one that wrote the commit under review. */
    distinct_from_fixer: independence.prefault("require"),
    /** Whether the agent may be the one that did the internal review of the same commit. */
    distinct_from_reviewer: independence.prefault("prefer"),
  }),
]);

/** Which external reviewers a repository uses and how their answers combine. An empty list turns the stage off. */
export const externalReview = z
  .strictObject({
    reviewers: z.array(text).default([]),
    mode: z.enum(["all", "any", "quorum"]).default("all"),
    /** Approvals needed in `quorum` mode. */
    quorum: positiveInt.optional(),
    /** Above 0 the reviewers take turns, one per commit, changing after this many reviewed commits. 0: all are asked. */
    rotate_every_rounds: count.default(0),
    /** What becomes of findings while `review.external` is `advisory`: `record`, or `fix` once for a commit. */
    advisory_findings: z.enum(["record", "fix"]).default("record"),
  })
  .prefault({});

/** What counts as approval of a head, beyond the review verdicts. */
export const approval = z
  .strictObject({
    /** Native approvals by humans required at the head. */
    human_approvals: count.default(0),
    /** Keep an approval across a clean base merge whose files are disjoint from the pull request's. */
    carry_on_base_merge: z.boolean().default(true),
    /** Whose "Request changes" review blocks the merge: `writers` (write access or a role in Hail) or `everyone`. */
    change_requests: z.enum(["writers", "everyone"]).default("writers"),
  })
  .prefault({});

/** The merge gate's predicates, in evaluation order. */
export const GATE_PREDICATES = [
  "consent",
  "trusted-author",
  "hold",
  "review-at-head",
  "external-review",
  "threads-resolved",
  "checks-green",
  "secrets-clean",
  "vulns-within-policy",
  "mergeable",
  "not-draft",
  "up-to-date",
  "merge-window",
  "budget",
] as const;

/**
 * Gate tuning. Configuration can only make the gate stricter: a predicate
 * cannot be removed, and an unreadable input can be set to `refuse` or
 * `wait`, never to `pass`.
 */
export const gate = z
  .strictObject({
    on_unreadable: z.partialRecord(z.enum(GATE_PREDICATES), z.enum(["refuse", "wait"])).default({}),
    /** Evaluations of a waiting gate before it stops with one notice. */
    max_attempts: positiveInt.default(5),
    retry_delay: duration.default("2m"),
  })
  .prefault({});
