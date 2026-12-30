import { z } from "zod";

/** What a repository can set a rule to. Mirrors `RuleMode` in the rules catalogue. */
export const RULE_MODES = ["off", "advisory", "required"] as const;

const text = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value === value.trim(), "must not start or end with whitespace");
const globs = z.array(text).max(64);
const someGlobs = globs.min(1);

/** Longest pattern a rule accepts. Mirrors the catalogue. */
const MAX_RULE_PATTERN_LENGTH = 200;

/**
 * True when `source` is a pattern a rule may run over pull request text: it
 * compiles, is short, and has no backreference and no quantified group that
 * itself contains a quantifier (the shape behind catastrophic backtracking).
 * Patterns come from the base branch's configuration, never from the pull
 * request; this check keeps an operator's own mistake from stalling a worker.
 */
function isSafeRulePattern(source: string): boolean {
  if (source.length === 0 || source.length > MAX_RULE_PATTERN_LENGTH) return false;
  if (/\\[1-9]|\\k</u.test(source)) return false;
  if (/\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)[+*{]/u.test(source)) return false;
  try {
    new RegExp(source, "u");
    return true;
  } catch {
    return false;
  }
}

const safePattern = z
  .string()
  .refine(
    isSafeRulePattern,
    `must be a regular expression of at most ${String(MAX_RULE_PATTERN_LENGTH)} characters without backreferences or nested quantifiers`,
  );

/** Dependency manifests across common ecosystems; the default of the dependency rules. */
const RULE_MANIFESTS: readonly string[] = [
  "**/package.json",
  "**/Cargo.toml",
  "**/pyproject.toml",
  "**/requirements*.txt",
  "**/go.mod",
  "**/Gemfile",
  "**/composer.json",
  "**/pom.xml",
  "**/build.gradle*",
  "**/*.csproj",
];

/** Dependency lockfiles across common ecosystems; the default of `lockfile-only-change`. */
const RULE_LOCKFILES: readonly string[] = [
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/Cargo.lock",
  "**/poetry.lock",
  "**/uv.lock",
  "**/go.sum",
  "**/Gemfile.lock",
  "**/composer.lock",
  "**/packages.lock.json",
];

/**
 * The parameters of every optional rule, mirroring `RULE_PARAMS` in the
 * rules catalogue (`src/policy/rules/params.ts`). Configuration may not
 * import the module it configures, so the schemas are repeated here and
 * `test/config/rules.test.ts` fails when a rule id, a parameter, a default
 * or a refinement differs between the two.
 */
export const RULE_SETTINGS = {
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
  "tests-changed-with-source": z.strictObject({
    source: someGlobs.default(["src/**"]),
    tests: someGlobs.default(["test/**", "tests/**", "**/*.test.*", "**/*.spec.*"]),
  }),
  "changelog-fragment-required": z.strictObject({
    /** Where a changelog entry lives. One added or modified match is enough. */
    paths: someGlobs.default(["changelog.d/*.md", "CHANGELOG.md"]),
    /** A pull request that changes only files matching these needs no entry. */
    exempt: globs.default([]),
  }),
  "forbidden-paths": z.strictObject({
    paths: someGlobs,
  }),
  "dependency-added-needs-approval": z.strictObject({
    manifests: someGlobs.default([...RULE_MANIFESTS]),
    /** Approvals by humans, of the current head commit, when a manifest changed. */
    approvals: z.int().min(1).max(20).default(1),
  }),
  "visual-approval": z.strictObject({
    paths: someGlobs,
    approvals: z.int().min(1).max(20).default(1),
    check: text.optional(),
  }),
  "lockfile-only-change": z.strictObject({
    lockfiles: someGlobs.default([...RULE_LOCKFILES]),
    manifests: someGlobs.default([...RULE_MANIFESTS]),
  }),
  "no-new-skip-markers": z.strictObject({
    /** Patterns looked for in added lines. Case-sensitive, compiled with the `u` flag. */
    patterns: z
      .array(safePattern)
      .min(1)
      .max(16)
      .default(["\\.(?:skip|only)\\(", "\\b(?:TODO|FIXME)\\b"]),
    /** Files inspected. */
    paths: someGlobs.default(["**"]),
  }),
  "commit-signoff": z.strictObject({
    /** True: merge commits need no sign-off. */
    ignore_merges: z.boolean().default(true),
  }),
} as const;

type RuleKey = keyof typeof RULE_SETTINGS;

/** Every rule id that configuration accepts, in catalogue order. */
export const RULE_KEYS = Object.keys(RULE_SETTINGS) as readonly RuleKey[];

const mode = z.enum(RULE_MODES);

/** One rule as written: a mode, or `{ mode, ...parameters }` checked by the rule's own strict schema. */
function setting<Id extends RuleKey>(id: Id) {
  return z.union([mode, z.strictObject({ mode, ...RULE_SETTINGS[id].shape })]).optional();
}

type Shape = { [Id in RuleKey]: ReturnType<typeof setting<Id>> };

const shape = Object.fromEntries(RULE_KEYS.map((id) => [id, setting(id)])) as Shape;

/**
 * The optional rules of one repository: `<rule id>: off | advisory |
 * required`, or `<rule id>: { mode, ...parameters }`. Every rule is off
 * unless named. Strict at both levels: a rule id that is not in the
 * catalogue and a parameter the rule does not have are load errors, and so
 * is switching on, in the short form, a rule that has a required parameter.
 *
 * Rules can only add conditions to the merge gate; no setting here removes
 * or relaxes a built-in predicate.
 */
export const rules = z
  .strictObject(shape)
  .superRefine((value, context) => {
    for (const id of RULE_KEYS) {
      const written = value[id];
      if (typeof written !== "string" || written === "off") continue;
      if (!RULE_SETTINGS[id].safeParse({}).success) {
        context.addIssue({
          code: "custom",
          path: [id],
          message: "has required parameters; write it as { mode, ... } with them",
        });
      }
    }
  })
  .prefault({});
