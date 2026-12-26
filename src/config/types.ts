/**
 * Configuration contracts: the shape of a loaded `hail.config.yaml`.
 *
 * Other modules do not import configuration. Composition code (the CLI) loads
 * it once and hands each module plain options; these types are what that
 * code reads. Keys are spelled as in the file (`snake_case`), durations and
 * sizes stay strings (parse them with `parseDuration` and `tryParseSize`),
 * and secrets appear only as references.
 */
import type { z } from "zod";
import type { AGENT_ROLES } from "./schema/agents.js";
import type { AUTHZ_ACTIONS, GrantableRole } from "./schema/access.js";
import type { REPO_MODES } from "./schema/platform.js";
import type { repoSettings, root } from "./schema/root.js";

export { ConfigError } from "./errors.js";
export type { ConfigIssue } from "./errors.js";
export { accountOf } from "./schema/primitives.js";
export type { AccountEntry, AccountInput, SecretRef } from "./schema/primitives.js";
import type { AccountEntry } from "./schema/primitives.js";

/** Makes a type read-only all the way down. A loaded configuration is frozen. */
export type DeepReadonly<T> = T extends (infer Item)[]
  ? readonly DeepReadonly<Item>[]
  : T extends object
    ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
    : T;

type Root = z.output<typeof root>;
type Settings = z.output<typeof repoSettings>;

/** One forge instance (`forges.<id>`). */
export type ForgeConfig = DeepReadonly<Root["forges"][string]>;
/** One agent (`agents.<id>`): a CLI adapter or a direct, in-process runner. */
export type AgentConfig = DeepReadonly<Root["agents"][string]>;
/** One external reviewer (`reviewers.<id>`). */
export type ReviewerConfig = DeepReadonly<Root["reviewers"][string]>;
/** Hail's own budgets. */
export type BudgetsConfig = DeepReadonly<Root["budgets"]>;
/** What happens when a budget or a provider runs out. */
export type ExhaustionConfig = DeepReadonly<Root["exhaustion"]>;
/** One step of an exhaustion policy. */
export type ExhaustionActionConfig = ExhaustionConfig["provider"][number];
/** How one role is staffed. */
export type RoleConfig = DeepReadonly<NonNullable<Settings["roles"]["review"]>>;
/** The security gate of one repository. */
export type SecurityConfig = DeepReadonly<Settings["security"]>;
/** The checks model of one repository. */
export type ChecksConfig = DeepReadonly<Settings["checks"]>;
/** The optional rules of one repository (`rules`), as written: a mode, or a mode with parameters, per rule id. */
export type RulesConfig = DeepReadonly<Settings["rules"]>;
/** The merge settings of one repository. */
export type MergeConfig = DeepReadonly<Settings["merge"]>;
/** The consent policy as configured; `auto` is settled against the forge's capabilities at startup. */
export type ConsentConfig = DeepReadonly<Settings["consent"]>;

/** The observability settings of the installation. */
export type ObservabilityConfig = DeepReadonly<Root["observability"]>;
/** The supervisor (hot reload) settings. */
export type SupervisorConfig = DeepReadonly<Root["supervisor"]>;
/** The `secrets:` section as written: declarations by name, plus `providers`. */
export type SecretsConfig = DeepReadonly<Root["secrets"]>;

/**
 * Who is trusted in one repository: the `trust` shorthand after loading.
 * `maintainers` is every explicitly listed maintainer (from `trust` and from
 * `authz.roles`); it is empty only when maintainers come from teams or the
 * forge's permission levels. Authorization decisions read {@link AuthzConfig}.
 */
export interface TrustConfig {
  readonly maintainers: readonly AccountEntry[];
  readonly command_authors: readonly AccountEntry[];
  /**
   * Other bots whose pull requests Hail may work on, matched by stable id.
   * Empty unless the file lists some. Not a role and not a trusted author.
   */
  readonly bot_authors: readonly AccountEntry[];
  readonly body_trust: Settings["trust"]["body_trust"];
}

/** Who holds one role after resolution. Accounts are stable ids; a login beside one is display only. */
export interface RoleGrantConfig {
  readonly users: readonly AccountEntry[];
  readonly teams: readonly string[];
}

/**
 * Authorization for one repository, with the `trust` shorthand folded into
 * the roles, every account normalised to `{ id, login? }` and every action
 * of the permission matrix filled in. Nothing here maps a login to an id:
 * the id is what the operator wrote.
 */
export type AuthzConfig = DeepReadonly<
  Omit<Settings["authz"], "permissions" | "roles" | "blocked">
> & {
  readonly roles: Readonly<Record<GrantableRole, RoleGrantConfig>>;
  readonly blocked: readonly AccountEntry[];
  readonly permissions: Readonly<Record<(typeof AUTHZ_ACTIONS)[number], GrantableRole>>;
};

/**
 * Everything Hail knows about one repository: `defaults` with the
 * repository's overrides layered on top and every default applied.
 */
export type RepoConfig = DeepReadonly<Omit<Settings, "trust" | "authz">> & {
  /** The repository's path on its forge. */
  readonly slug: string;
  /** The id of the forge instance it lives on; always a key of `forges`. */
  readonly forge: string;
  /** The roles whose agents may read the files of the worker's user. Never from `defaults`. */
  readonly accept_agents_read_worker_files: readonly (typeof AGENT_ROLES)[number][];
  /** False exactly when `mode` is `off`. */
  readonly enabled: boolean;
  /** `live`: act. `shadow`: decide and log every effect, write nothing. `off`: ignore. */
  readonly mode: (typeof REPO_MODES)[number];
  /** Whether this instance serves the repository (`routing.owned_repos`). Events for others are dropped. */
  readonly owned: boolean;
  readonly trust: TrustConfig;
  readonly authz: AuthzConfig;
};

/**
 * A loaded, validated and frozen configuration. `repos` holds the resolved
 * view of every listed repository; `defaults` is not exposed, because reading
 * it instead of a repository's view would skip that repository's overrides.
 */
export type HailConfig = DeepReadonly<Omit<Root, "defaults" | "repos" | "default_forge">> & {
  /** The forge whose thread keys carry no suffix; always a key of `forges`. */
  readonly default_forge: string;
  readonly repos: Readonly<Record<string, RepoConfig>>;
  /**
   * What holds for a repository that is not listed: `defaults` alone, and
   * `off`. Only for ending what Hail started there before it was taken out
   * (ADR 0012); it never makes a repository served.
   */
  readonly unlisted: Omit<RepoConfig, "slug" | "forge">;
};
