import { z } from "zod";
import { tryParseDuration } from "../../util/duration.js";
import { glob, globs, text, duration } from "./primitives.js";

/** Priority labels, highest first, when a repository does not name its own. */
export const DEFAULT_BUILD_PRIORITIES = ["P0", "P1", "P2", "P3"] as const;

/**
 * Paths that ask for a person before a build, when a repository does not name
 * its own: sign-in, an auth file, secrets, payment, database migrations and
 * CI. A list of your own replaces it.
 */
export const DEFAULT_ASK_FIRST_PATHS = [
  "**/auth/**",
  "**/auth.*",
  "**/login/**",
  "**/signin/**",
  "**/sign-in/**",
  "**/oauth/**",
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/secrets/**",
  "**/*secret*",
  "**/credentials/**",
  "**/billing/**",
  "**/payment/**",
  "**/payments/**",
  "**/checkout/**",
  "**/migrations/**",
  "**/.github/workflows/**",
  "**/.github/actions/**",
  "**/.gitea/workflows/**",
  "**/.forgejo/workflows/**",
  "**/.gitlab-ci.yml",
  "**/.gitlab/ci/**",
  "**/azure-pipelines*.yml",
  "**/.azure-pipelines/**",
  "**/bitbucket-pipelines.yml",
  "**/.circleci/**",
  "**/Jenkinsfile",
] as const;

const between = (min: number, max: number): string => `must be from ${min} to ${max}`;

const countBetween = (min: number, max: number) =>
  z.int().min(min, between(min, max)).max(max, between(min, max));

const placeNoticeAfter = duration.refine((value) => {
  const milliseconds = tryParseDuration(value);
  return (
    milliseconds !== null && milliseconds >= 60_000 && milliseconds <= 30 * 24 * 60 * 60 * 1000
  );
}, "must be from 1m to 30d");
const unreadWait = duration.refine((value) => {
  const milliseconds = tryParseDuration(value);
  return milliseconds !== null && milliseconds >= 5 * 60_000 && milliseconds <= 24 * 60 * 60_000;
}, "must be from 5m to 24h");

const pullTitle = text
  .max(150, "must have at most 150 characters")
  .refine((value) => !/[\r\n]/u.test(value), "must be one line")
  .refine(
    (value) =>
      [...value.matchAll(/\{([^{}]*)\}/gu)].every(
        ([, name]) => name === "title" || name === "issue",
      ),
    "may use only {title} and {issue}",
  )
  .refine((value) => value.includes("{issue}"), "must contain {issue}");

/**
 * Whether a person must approve the plan before a build. `labels` is checked
 * on the merged repository: the list has to name a label, and that check
 * lives in `checkRepo` because the mode and the list can be set apart.
 */
const planApproval = z
  .strictObject({
    /** `never`: a plan that fits is built. `labels`: only when the issue has one of `labels`. `always`: every plan that fits. */
    mode: z.enum(["never", "labels", "always"]).default("never"),
    /** Issue labels that require approval when `mode` is `labels`. At most 16. */
    labels: z.array(text).max(16, "must name at most 16 labels").default([]),
  })
  .prefault({});

/**
 * How opted-in issues are ordered after a person's manual order. A label
 * counts only when a maintainer applied it. The labels must differ; that
 * check is on the merged repository.
 */
const order = z
  .strictObject({
    /** Comes before every priority label. Omitted: none. */
    top: text.optional(),
    /** Highest first. Omitted: P0, P1, P2, P3. */
    priorities: z
      .array(text)
      .max(16, "must name at most 16 labels")
      .default([...DEFAULT_BUILD_PRIORITIES]),
    /** Comes after the priority labels and before everything else. */
    bug: text.default("bug"),
  })
  .prefault({});

/**
 * Turning an issue into a pull request. Off until a repository sets
 * `enabled`. Nothing calls it yet.
 */
export const build = z
  .strictObject({
    /** Off until a repository switches building on. Nothing calls it yet. */
    enabled: z.boolean().default(false),
    /**
     * The issue label a maintainer sets. It must differ from the pull request
     * opt-in label. Nothing calls it yet.
     */
    label: text.default("bot:build"),
    /** Whether a person must approve the plan. Nothing calls it yet. */
    plan_approval: planApproval,
    /**
     * Labels, paths and words that ask for a person first. On a plan that is
     * a question. After a build the pull request is created held. The agent
     * may add a question and may not remove one. Nothing calls it yet.
     */
    ask_first: z
      .strictObject({
        /** Issue labels. At most 32. */
        labels: z.array(text).max(32, "must name at most 32 labels").default([]),
        /**
         * Paths. At most 64. A list of your own replaces the default, which
         * covers sign-in, an auth file, secrets, payment, database migrations
         * and CI.
         */
        paths: z
          .array(glob)
          .max(64, "must name at most 64 paths")
          .default([...DEFAULT_ASK_FIRST_PATHS]),
        /** Words in the issue text. At most 32. */
        words: z.array(text).max(32, "must name at most 32 words").default([]),
      })
      .prefault({}),
    /**
     * What to do when the plan is too big for one pull request: split it into
     * linked child issues, ask first, or only propose the parts. A part is
     * never split again. Nothing calls it yet.
     */
    oversized: z.enum(["split", "ask", "propose"]).default("split"),
    /**
     * Whether a split posts a comment. `ask` always asks, whatever this is.
     * Nothing calls it yet.
     */
    split_notice: z.enum(["comment", "none"]).default("comment"),
    /**
     * Open pull requests Hail created, counting builds in flight. From 1 to
     * 20. Nothing calls it yet.
     */
    max_open_prs: countBetween(1, 20).default(3),
    /** Attempts per opt-in, from 1 to 10. Nothing calls it yet. */
    attempts: countBetween(1, 10).default(2),
    /**
     * How often the agent may correct its own build after the host's checks
     * refused it, per attempt. From 0 to 5. Nothing calls it yet.
     */
    corrections: countBetween(0, 5).default(2),
    /**
     * How many times a stored build is checked again when a file it changes,
     * or the check configuration, changes on the base. From 1 to 10. At the
     * limit it is published when it still merges cleanly. Nothing calls it yet.
     */
    max_rechecks: countBetween(1, 10).default(2),
    /** Replans per split part and round when a moved base invalidates its plan. */
    max_replans: countBetween(0, 10).default(2),
    /** Maximum wait for a required fact that cannot currently be read. */
    unread_wait: unreadWait.default("1h"),
    /** Time a stored build waits for a place before one notice. */
    place_notice_after: placeNoticeAfter.default("2h"),
    /** The title of the pull request, with `{title}` and `{issue}`. Nothing calls it yet. */
    pr_title: pullTitle.default("{title} (#{issue})"),
    /** Paths that are never documentation for proof classification, whatever their file type. */
    never_documentation: globs
      .max(64, "must name at most 64 paths")
      .default([
        "**/prompts/**",
        "**/AGENTS.md",
        "**/CLAUDE.md",
        "**/GEMINI.md",
        "**/SKILL.md",
        "**/.cursorrules",
        "**/.github/copilot-instructions.md",
        "**/.claude/**",
        "**/.cursor/rules/**",
      ]),
    /**
     * Share of `limits.pr` one plan may use, greater than 0 and at most 1.
     * Nothing calls it yet.
     */
    max_share: z
      .number()
      .gt(0, "must be greater than 0 and at most 1")
      .max(1, "must be greater than 0 and at most 1")
      .default(0.5),
    /**
     * How many parts a split may make, from 2 to 20. A split needs at least
     * two. Nothing calls it yet.
     */
    max_parts: countBetween(2, 20).default(5),
    /** The order of opted-in issues. Nothing calls it yet. */
    order,
  })
  .prefault({});
