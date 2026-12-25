import { configFor } from "../../config/resolve.js";
import type { HailConfig, RepoConfig } from "../../config/types.js";
import { mayActOn, readOwnership, repoOwnershipId } from "../../core/ownership.js";
import type { OwnershipDecision } from "../../core/ownership.js";
import type { Clock, Logger, RepoOwnershipStore } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import { threadKeyFor } from "../../forge/types.js";
import { createConsentReader } from "../../pipeline/consent/index.js";
import { DEFAULT_COMMAND_TAG_SET } from "../../pipeline/handlers/deps.js";
import type { HandlerDeps, LoopVerdict, RepoSettings } from "../../pipeline/handlers/deps.js";
import { ownAccountIds, toAuthzOptions } from "./access.js";
import { toConsentPolicy } from "./loop.js";
import { toReviewStages } from "./review.js";

/** The state stores a handler bundle is built on. Which implementation is behind each is the root's decision. */
export type HandlerStores = Pick<
  HandlerDeps,
  | "jobs"
  | "threads"
  | "effects"
  | "waits"
  | "holds"
  | "optIns"
  | "limitGrants"
  | "audit"
  | "commandSpend"
  | "commandConsent"
>;

/** What {@link composeHandlerDeps} needs besides the stores. */
export interface HandlerDepsInput {
  readonly config: HailConfig;
  /** Already wrapped by the write guard; see `composeForges`. */
  readonly forges: ForgeRegistry;
  readonly stores: HandlerStores;
  readonly ownership: Pick<RepoOwnershipStore, "owner">;
  /** This instance's id in the ownership lease (`routing.instance_id`). */
  readonly instanceId: string;
  readonly clock: Clock;
  readonly log: Logger;
  readonly metrics: HandlerDeps["metrics"];
}

/**
 * The ownership lease key of a repository for this composition. It is built
 * from the forge's base URL and the slug, and deliberately not from the
 * forge's repository id: handlers address a repository through its thread
 * key, which carries no id, and a claim and the check before a write must
 * use the same key or the check could never pass.
 */
export function leaseKeyOf(forges: ForgeRegistry, repo: RepoRef): string {
  return repoOwnershipId(forges.get(repo.forgeId).instance, { slug: repo.slug });
}

function listed(config: HailConfig, repo: RepoRef): RepoConfig | undefined {
  const found = configFor(config, repo.slug);
  return found === undefined || found.forge !== repo.forgeId ? undefined : found;
}

/**
 * Whether this instance may act on a repository right now, with the reason
 * when it may not. Reads the lease from the store on every call.
 *
 * Invariant: the one place the composed process decides ownership. The
 * handlers' `mayAct` and the worker's check before a handler runs both ask
 * here, so they can never disagree. A forge that is not composed, a throw
 * and an unreadable lease are all "not allowed".
 */
export async function ownershipOf(
  input: Pick<HandlerDepsInput, "config" | "forges" | "ownership" | "instanceId">,
  repo: RepoRef,
): Promise<OwnershipDecision> {
  const settings = listed(input.config, repo);
  if (settings === undefined || !input.forges.ids().includes(repo.forgeId)) {
    return { allowed: false, reason: "not-listed" };
  }
  const key = leaseKeyOf(input.forges, repo);
  return mayActOn(key, await readOwnership(input.ownership, key), {
    instanceId: input.instanceId,
    repo: { mode: settings.mode, owned: settings.owned },
  });
}

/**
 * Builds the bundle every pipeline handler works from.
 *
 * Invariants:
 * - `mayAct` reads the ownership lease from the store on every call and
 *   answers `allowed` only for a listed repository routed to this instance,
 *   not off, whose lease names this instance. Any failure is "not allowed".
 * - Settings come from the loaded configuration only, never from a pull
 *   request; a repository that is not listed has no settings and nothing is
 *   done for it.
 * - Consent is read fresh on every call, through the guarded code host.
 * - Identity is account ids: the trusted-author list, the bot's own accounts
 *   and who may opt in are compared by id, never by login.
 *
 * Not composed yet, and therefore closed: there is no live permission lookup
 * (`permissions` answers undefined, so a role comes only from the configured
 * account lists), and the ownership store has no fencing epoch (`epoch` is
 * null).
 */
export function composeHandlerDeps(input: HandlerDepsInput): HandlerDeps {
  const { config, forges, stores, clock, log } = input;
  const threadKeyOf = (pr: { readonly repo: RepoRef; readonly number: number }): string =>
    threadKeyFor(pr, forges.defaultForgeId);

  const settingsFor = (repo: RepoRef): RepoSettings | null => {
    const settings = listed(config, repo);
    const forge = config.forges[repo.forgeId];
    if (settings === undefined || forge === undefined) return null;
    const host = forges.get(repo.forgeId);
    const authz = toAuthzOptions(config, settings);
    const trusted = new Set(settings.authz.roles.maintainer.users.map((account) => account.id));
    return {
      consent: toConsentPolicy(settings, host.capabilities),
      consentContext: {
        isTrustedAuthor: (actor) => trusted.has(actor.id),
        selfAccountIds: ownAccountIds(forge),
        mayOptIn: (actor) => trusted.has(actor.id),
      },
      authz: authz.command,
      rateLimits: authz.rateLimits,
      denialNotice: authz.denialNotice,
      tags: {
        ...DEFAULT_COMMAND_TAG_SET,
        review: settings.commands.review,
        fix: settings.commands.fix,
        retry: settings.commands.retry,
        approve: settings.commands.approve,
      },
      markerNamespace: host.capabilities.hiddenMarkers ? settings.markers.prefix : null,
    };
  };

  return {
    forges,
    ...stores,
    permissions: () => undefined,
    readConsent: (pr) => {
      const settings = settingsFor(pr.repo);
      if (settings === null) {
        // Not listed: the empty label grants nothing, so the reader answers "no consent".
        return createConsentReader({
          isTrustedAuthor: () => false,
          selfAccountIds: [],
          policy: { mode: "label", label: "" },
          getPr: (ref) => forges.get(ref.repo.forgeId).prs.get(ref),
          threadKeyOf,
        })(pr);
      }
      const host = forges.get(pr.repo.forgeId);
      const labelAppliedBy = host.editHistory?.labelAppliedBy?.bind(host.editHistory);
      return createConsentReader({
        ...settings.consentContext,
        policy: settings.consent,
        getPr: (ref) => host.prs.get(ref),
        threadKeyOf,
        commandStore: stores.commandConsent,
        ...(labelAppliedBy === undefined ? {} : { labelAppliedBy }),
      })(pr);
    },
    mayAct: async (repo) => ({ allowed: (await ownershipOf(input, repo)).allowed, epoch: null }),
    settingsFor,
    stages: (repo) => {
      const stages = toReviewStages(config, repo.slug);
      return stages === undefined
        ? { internal: "off", external: "off" }
        : { internal: stages.internal, external: stages.external };
    },
    loopGovernor: (state): Promise<LoopVerdict> => {
      // The interim bound until the loop governor is composed: the configured round limit, as a stop.
      const slug = state.threadKey.replace(/#\d+(?:@.*)?$/u, "");
      const limit = configFor(config, slug)?.review.max_rounds ?? 0;
      return Promise.resolve(
        state.cycle < limit
          ? { action: "continue" }
          : {
              action: "stop",
              reason: "max-rounds",
              detail: `the pull request reached the configured limit of ${String(limit)} rounds`,
            },
      );
    },
    self: (forgeId) => ({ accountIds: ownAccountIds(config.forges[forgeId]) }),
    clock,
    log,
    metrics: input.metrics,
  };
}
