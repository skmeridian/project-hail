/**
 * The parameters of every optional rule, as written in configuration.
 *
 * This file imports nothing but `zod`, so the configuration module can build
 * its `rules:` section from the same schemas the rules are typed with: the
 * two cannot disagree about a rule id, a parameter or a default. Every
 * object is strict, so an unknown parameter is a load error, and nothing is
 * transformed.
 */
import { z } from "zod";

/** What a repository can set a rule to. `off`: never evaluated. `advisory`: reported once, never blocks. `required`: blocks the merge. */
export const RULE_MODES = ["off", "advisory", "required"] as const;

/** A rule's mode. */
export type RuleMode = (typeof RULE_MODES)[number];

const text = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value === value.trim(), "must not start or end with whitespace");
const globs = z.array(text).max(64);
const someGlobs = globs.min(1);

/**
 * One strict parameter schema per rule id. The keys of this object are the
 * catalogue: a rule exists exactly when it has an entry here.
 */
export const RULE_PARAMS = {
  "conventional-title": z.strictObject({
    /** Accepted types. */
    types: z
      .array(text)
      .min(1)
      .default([
        "feat",
        "fix",
        "docs",
        "style",
        "refactor",
        "perf",
        "test",
        "build",
        "ci",
        "chore",
        "revert",
      ]),
    /** True: a `(scope)` is mandatory. */
    require_scope: z.boolean().default(false),
    /** Accepted scopes. Empty: any scope. */
    scopes: z.array(text).default([]),
  }),
  "description-not-empty": z.strictObject({
    /** Fewest characters of description, not counting HTML comments and surrounding whitespace. */
    min_length: z.int().min(1).max(10_000).default(1),
  }),
  "linked-issue": z.strictObject({
    /** True: a bare `#123` is not enough; a closing keyword (`Closes #123`, `Fixes …`) is needed. */
    require_keyword: z.boolean().default(false),
  }),
  "required-labels": z.strictObject({
    labels: z.array(text).min(1).max(32),
    /** `all`: every label must be present. `any`: one is enough. */
    match: z.enum(["all", "any"]).default("all"),
  }),
  "branch-naming": z.strictObject({
    /** Globs the head branch must match (one is enough). `*` does not cross `/`. */
    patterns: someGlobs,
  }),
  "human-approvals": z.strictObject({
    /** Approvals by humans, of the current head commit. */
    count: z.int().min(1).max(20).default(1),
  }),
  "commit-signoff": z.strictObject({
    /** True: merge commits need no sign-off. */
    ignore_merges: z.boolean().default(true),
  }),
} as const;

/** The id of a rule in the catalogue. */
export type RuleId = keyof typeof RULE_PARAMS;

/** Every rule id, in catalogue order. */
export const RULE_IDS = Object.keys(RULE_PARAMS) as readonly RuleId[];

/** A rule's parameters with every default applied. */
export type RuleParams<Id extends RuleId> = z.output<(typeof RULE_PARAMS)[Id]>;

/** True when `value` is the id of a rule in the catalogue. */
export function isRuleId(value: string): value is RuleId {
  return Object.hasOwn(RULE_PARAMS, value);
}
