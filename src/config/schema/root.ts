import { z } from "zod";
import { isValidRepoSlug } from "../../util/threadKey.js";
import { authz } from "./access.js";
import { account, agent, AGENT_ROLES, roles } from "./agents.js";
import { build } from "./build.js";
import { budgets, exhaustion } from "./budgets.js";
import { checks, merge, queue, sync } from "./delivery.js";
import { forge } from "./forges.js";
import { limits } from "./limits.js";
import {
  cleanup,
  jobs,
  notices,
  reconcile,
  retention,
  worker,
  website,
  workspace,
} from "./host.js";
import {
  approval,
  commands,
  consent,
  externalReview,
  fix,
  gate,
  instructions,
  markers,
  mentions,
  review,
  reviewer,
  trust,
} from "./policy.js";
import { observability, policy, REPO_MODES, routing, secrets, supervisor } from "./platform.js";
import { forgeId, id } from "./primitives.js";
import { rules } from "./rules.js";
import { security } from "./security.js";

/**
 * The sections that can differ per repository. They appear under `defaults`
 * (applied to every repository) and under `repos.<slug>` (overrides).
 */
const repoSettingsShape = {
  trust,
  authz,
  consent,
  commands,
  markers,
  mentions,
  roles,
  review,
  fix,
  build,
  limits,
  external_review: externalReview,
  approval,
  gate,
  rules,
  checks,
  security,
  merge,
  sync,
  queue,
  instructions,
};

/** Names of the per-repository sections, in documentation order. */
export const REPO_SECTIONS = Object.keys(
  repoSettingsShape,
) as readonly (keyof typeof repoSettingsShape)[];

/** Per-repository settings with every default applied. */
export const repoSettings = z.strictObject(repoSettingsShape);

/** One entry of `repos`: which forge the repository lives on, plus overrides of `defaults`. */
export const repoEntry = z.strictObject({
  /** The forge instance. Omitted: the default forge. */
  forge: forgeId.optional(),
  /** False: Hail ignores the repository without the entry having to be deleted. */
  enabled: z.boolean().default(true),
  /**
   * `live`: act. `shadow`: ingest, decide and log every effect it would
   * take, write nothing. `off`: ignore. Omitted: `live`, or `off` when
   * `enabled` is false.
   */
  mode: z.enum(REPO_MODES).optional(),
  /**
   * The roles whose agents may read files of the worker's user outside the
   * checkout while the repository is `live`. Everything that user can read may
   * then end up in a text or a commit that Hail publishes there. It belongs to
   * one repository, so `defaults` does not have it, and it does not count for
   * a public repository.
   */
  accept_agents_read_worker_files: z.array(z.enum(AGENT_ROLES)).default([]),
  ...repoSettingsShape,
});

/**
 * A repository slug is the forge's own path (`owner/name`, a nested
 * `group/sub/project`, `org/project/repo`). Thread keys are built from it, so
 * the characters that delimit keys are rejected here.
 */
const slug = z
  .string()
  .refine(isValidRepoSlug, "must be the repository's path on its forge, such as owner/name");

const nonEmpty = (value: Readonly<Record<string, unknown>>): boolean =>
  Object.keys(value).length > 0;

/**
 * The whole configuration file. Strict at every level: an unknown key is an
 * error. Repositories are an explicit list; Hail never acts on a repository
 * that is not named here.
 */
export const root = z.strictObject({
  /** The file format version. */
  version: z.literal(1),
  secrets,
  /** The forge whose thread keys carry no suffix. Required when more than one forge is configured. */
  default_forge: forgeId.optional(),
  forges: z.record(forgeId, forge).refine(nonEmpty, "must configure at least one forge"),
  agents: z.record(id, agent).refine(nonEmpty, "must configure at least one agent"),
  /** Vendor accounts, by a name of your choice. Needed when a sign-in is used on more than one host. */
  accounts: z.record(id, account).default({}),
  reviewers: z.record(id, reviewer).default({}),
  budgets,
  exhaustion,
  workspace,
  worker,
  website: website.optional(),
  cleanup,
  retention,
  jobs,
  reconcile,
  notices,
  observability,
  policy,
  supervisor,
  routing,
  defaults: repoSettings.prefault({}),
  repos: z.record(slug, repoEntry).refine(nonEmpty, "must list at least one repository"),
});

/** Names of the top-level keys, in documentation order. */
export const TOP_LEVEL_KEYS = Object.keys(root.shape) as readonly (keyof typeof root.shape)[];
