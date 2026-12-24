/**
 * Policy plugin contracts. A deployment supplies its own policy as plugin
 * modules; nothing organisation-specific is compiled into Hail.
 *
 * Everything a plugin provides is a pure function over data Hail hands it:
 * a snapshot and the list of changed files. A plugin gets no code-host
 * client, no secrets and no IO, so it can add or tighten rules but cannot act.
 */
import type { ChangedFile } from "../forge/types.js";
import type { OnFail, PrSnapshot, Readable, SnapshotField } from "../pipeline/types.js";

/** The data a rule is given: the fresh snapshot and the files the pull request changes. */
export interface RuleInput {
  readonly snapshot: PrSnapshot;
  readonly files: readonly ChangedFile[];
}

/** What a plugin predicate returns when it does not pass. Hail builds the `Blocker`, so a plugin cannot speak for another predicate. */
export interface PolicyBlock {
  /** Stable lowercase code; notices are once per (reason, head). */
  readonly reason: string;
  /** One plain sentence for the notice. Must not contain text from the pull request. */
  readonly message: string;
}

/**
 * A gate predicate supplied by a plugin. It is added after every built-in
 * predicate and can only block; it can never replace, reorder or relax one.
 */
export interface PolicyGatePredicate {
  /** Unique within the plugin. The effective id is `<plugin name>/<id>`. */
  readonly id: string;
  readonly description: string;
  /** Snapshot fields that must be readable for `check` to run. */
  readonly inputs: readonly SnapshotField[];
  /** Must be declared: what an unreadable input means for this predicate. */
  readonly onUnreadable: "refuse" | "wait" | "pass";
  readonly onFail: OnFail;
  readonly recheckAtMerge?: boolean;
  /** Position among plugin predicates; lower runs first. Default 0. Ties keep load order. */
  readonly order?: number;
  /** Pure. Receives a private copy of the snapshot. */
  check(snapshot: PrSnapshot): "pass" | PolicyBlock;
}

/** Limits a review rule can impose. Rules only tighten: the smallest value wins. */
export interface ReviewLimits {
  /** Upper bound on review rounds for this pull request. */
  readonly maxRounds?: number;
}

/** Tightens the review loop for pull requests the rule applies to. */
export interface ReviewRule {
  readonly id: string;
  readonly description: string;
  /** Pure. Returns the limits to impose, or null when the rule does not apply. */
  apply(input: RuleInput): ReviewLimits | null;
}

/** Marks a kind of change as risky. `human-approval` blocks the merge until a person approves the head; `finding` raises a review finding. */
export interface RiskyChangeRule {
  readonly id: string;
  readonly description: string;
  readonly requires: "human-approval" | "finding";
  /** Pure. True when the pull request contains the risky change. */
  matches(input: RuleInput): boolean;
}

/** The model calls a skip rule can decide about. */
export type SkipStage = "internal-review" | "external-review";

/**
 * Decides that a model call is not needed. A skip saves the call and nothing
 * else: it records no verdict, so it can never make the gate pass.
 */
export interface SkipRule {
  readonly id: string;
  readonly description: string;
  readonly stage: SkipStage;
  /** Pure. True when the call can be skipped. */
  skip(input: RuleInput): boolean;
}

/** Extra wording for notices with a given blocker reason. Built-in actions are kept; a template only adds. */
export interface NoticeTemplate {
  /** Replaces the notice's explanation. */
  readonly why?: string;
  /** Appended to the built-in actions. */
  readonly actions?: readonly string[];
}

/** What a plugin module provides. Every part is optional. */
export interface PolicyDefinition {
  /** Lowercase name, unique across loaded plugins. Prefixes every rule id. */
  readonly name: string;
  readonly gatePredicates?: readonly PolicyGatePredicate[];
  readonly reviewRules?: readonly ReviewRule[];
  readonly riskyChangeRules?: readonly RiskyChangeRule[];
  readonly skipRules?: readonly SkipRule[];
  /** Keyed by blocker reason. */
  readonly noticeTemplates?: Readonly<Record<string, NoticeTemplate>>;
}

/**
 * The stable surface a plugin is written against. Pure helpers only: there
 * is deliberately nothing here that reads or writes anything.
 */
export interface PolicyApi {
  /** Bumped only for a breaking change to this interface. */
  readonly version: 1;
  /** Validates a definition and returns it frozen. Throws `PolicyDefinitionError` on a bad one. */
  definePolicy(definition: PolicyDefinition): PolicyDefinition;
  /** Every path a change touches, including the old path of a rename. */
  changedPaths(files: readonly ChangedFile[]): string[];
  /** True when `path` matches at least one glob (`*`, `**`, `?`; `/`-separated; case-sensitive). */
  matchesAny(path: string, globs: readonly string[]): boolean;
  /** True when there is at least one changed path and every one matches a glob. */
  allPathsMatch(files: readonly ChangedFile[], globs: readonly string[]): boolean;
  /** True when some changed path matches a glob. */
  anyPathMatches(files: readonly ChangedFile[], globs: readonly string[]): boolean;
  /** The value of a readable field, or undefined. For fields a predicate did not declare as inputs. */
  readValue<T>(field: Readable<T>): T | undefined;
}

/** A plugin module's `policy` export: a definition, or a function that builds one from the API. */
export type PolicyExport = PolicyDefinition | ((api: PolicyApi) => PolicyDefinition);

/** A validated plugin, with where it came from. */
export interface LoadedPolicy {
  readonly name: string;
  /** The configured path or package name, for `hail policy list`. */
  readonly source: string;
  readonly definition: PolicyDefinition;
}

/** A plugin function threw or returned something invalid. Reported, and always treated as a block. */
export interface PolicyFault {
  /** Qualified rule id, `<plugin name>/<id>`. */
  readonly rule: string;
  /** Error class or a short fixed description. Never the error message, which could carry untrusted text. */
  readonly detail: string;
}

/** The reason code of every blocker produced by a faulty plugin. One code, so one notice per head. */
export const POLICY_ERROR_REASON = "policy-error";
