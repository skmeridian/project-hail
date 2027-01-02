import type { HailConfig } from "../../config/types.js";
import { mayActOn, readOwnership } from "../../core/ownership.js";
import type { OwnershipDecision } from "../../core/ownership.js";
import type { Clock, Logger, RepoOwnershipStore } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import { threadKeyFor } from "../../forge/types.js";
import { holdWords } from "../../util/holdTag.js";
import type { PushRecord } from "../../pipeline/consent/botPush.js";
import { createConsentReader, ownBuildOf } from "../../pipeline/consent/index.js";
import { DEFAULT_COMMAND_TAG_SET } from "../../pipeline/handlers/deps.js";
import {
  FIX_AUTHOR_EFFECT,
  RESOLVE_PUSH_EFFECT,
  UPDATE_PUSH_EFFECT,
} from "../../pipeline/handlers/fixAuthor.js";
import type { HandlerDeps, OwnershipGrant, RepoSettings } from "../../pipeline/handlers/deps.js";
import { parseDuration } from "../../util/duration.js";
import { toldChanges } from "../../pipeline/handlers/issueTalk.js";
import { activeStops } from "../../pipeline/handlers/stops.js";
import {
  externalReviewerIds,
  optInByRole,
  ownAccountIds,
  toAuthzOptions,
  trustedPeople,
} from "./access.js";
import type { EndingRepos } from "./endingRepos.js";
import { listedRepo } from "./forges.js";
import { stricterMode } from "./jobModes.js";
import type { JobModes } from "./jobModes.js";
import { toConsentPolicy } from "./loop.js";
import type { RepoIdentities } from "./repoIdentity.js";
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
  | "shadowDecisions"
  | "builds"
>;

/** What {@link composeHandlerDeps} needs besides the stores. */
export interface HandlerDepsInput {
  readonly config: HailConfig;
  /** Already wrapped by the write guard; see `composeForges`. */
  readonly forges: ForgeRegistry;
  readonly stores: HandlerStores;
  /**
   * The configuration as its file says now ({@link followStops}). It can
   * only stop work on a repository or its writes; every setting comes from
   * `config`. Absent: a repository is served as `config` says until the process ends.
   */
  readonly configNow?: () => Promise<HailConfig>;
  /** The mode source the write guard of `forges` asks. Required: without it a running agent would never hear of a stop. */
  readonly modes: Pick<JobModes, "outlived" | "isLast" | "holds">;
  /** Repositories given up before the start, of which only the merge-queue entries are still taken out. */
  readonly ending?: Pick<EndingRepos, "settingsOf">;
  readonly ownership: Pick<RepoOwnershipStore, "owner">;
  /** Connects a repository's slug to its lease key. */
  readonly identities: Pick<RepoIdentities, "leaseKeyOf">;
  /** This instance's id in the ownership lease (`routing.instance_id`). */
  readonly instanceId: string;
  readonly clock: Clock;
  readonly log: Logger;
  readonly metrics: HandlerDeps["metrics"];
  /** Bounds every loop. It counts for itself, from the stores; see `composeLoopGovernor`. */
  readonly loopGovernor: HandlerDeps["loopGovernor"];
  /** What the review and fix handlers run agents with; see `unavailableAgentStep`. */
  readonly agentStep: HandlerDeps["agentStep"];
  readonly mergeStep: HandlerDeps["mergeStep"];
}

/** What the ownership decision needs. */
export interface OwnershipInput extends Pick<
  HandlerDepsInput,
  "config" | "configNow" | "ending" | "ownership" | "identities" | "instanceId"
> {
  readonly forges: Pick<ForgeRegistry, "ids">;
}

/**
 * {@link ownershipOf} by the configuration the process started with, whatever
 * the file says now. One that was given up before that needs only the lease.
 */
export async function ownershipAtStart(
  input: OwnershipInput,
  repo: RepoRef,
): Promise<OwnershipDecision> {
  const { config, forges, ownership, identities, instanceId } = input;
  if (input.ending?.settingsOf(repo) !== undefined && forges.ids().includes(repo.forgeId)) {
    const key = identities.leaseKeyOf(repo);
    const allowed = { mode: "shadow", owned: true } as const;
    return mayActOn(key, await readOwnership(ownership, key), { instanceId, repo: allowed });
  }
  return ownershipOf({ config, forges, ownership, identities, instanceId }, repo);
}

/**
 * Whether this instance may act on a repository right now, with the reason
 * when it may not. Reads the lease from the store on every call.
 *
 * Invariant: the one place the composed process decides ownership. The
 * handlers' `mayAct` and the worker's check before a handler runs both ask
 * here, so they can never disagree. A forge that is not composed, a throw
 * and an unreadable lease are all "not allowed". So is a repository that was
 * taken out of the configuration file, or switched off there, after this
 * process started (`dropped`): that is how a person stops Hail for it. Work
 * for it waits, because it may come back; see `ownedOrNotNow`.
 */
export async function ownershipOf(
  input: OwnershipInput,
  repo: RepoRef,
): Promise<OwnershipDecision> {
  const settings = listedRepo(input.config, repo);
  if (settings === undefined || !input.forges.ids().includes(repo.forgeId)) {
    return { allowed: false, reason: "not-listed" };
  }
  let { mode, owned } = settings;
  if (input.configNow !== undefined && owned && mode !== "off") {
    const now = listedRepo(await input.configNow(), repo);
    // Routed to another instance is not dropped: the work is that instance's.
    if (now === undefined || (now.owned && now.mode === "off")) {
      return { allowed: false, reason: "dropped" };
    }
    mode = stricterMode(mode, now.mode);
    ({ owned } = now);
  }
  const key = input.identities.leaseKeyOf(repo);
  return mayActOn(key, await readOwnership(input.ownership, key), {
    instanceId: input.instanceId,
    repo: { mode, owned },
  });
}

/**
 * What a handler is told when it asks whether it may act (`mayAct`).
 *
 * Invariants:
 * - A job that was told a mode the file no longer allows gets "not now": it
 *   goes back to the queue, where the next look decides. Ended instead, an
 *   entry in a merge queue would have nobody to take it out.
 * - A job that ends what Hail started in a given-up repository needs the
 *   lease like any other, but not the file.
 */
export async function grantOf(
  input: OwnershipInput & Pick<HandlerDepsInput, "modes">,
  repo: RepoRef,
): Promise<OwnershipGrant> {
  const { modes } = input;
  const decision = modes.isLast(repo)
    ? await ownershipAtStart(input, repo)
    : await ownershipOf(input, repo);
  if (modes.outlived(repo)) return { allowed: false, notNow: true };
  if (decision.allowed) return { allowed: true, epoch: decision.epoch };
  // The same line as the worker's preflight draws: nobody here will ever do work that is not listed or off.
  return { allowed: false, notNow: !["not-listed", "off"].includes(decision.reason) };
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
 *   and who may opt in are compared by id, never by login. Who else may opt in
 *   by a role on the code host is asked there on every read of the consent.
 * - The permission lookup is the forge's own and is there whatever the
 *   configuration says. Whether its answers grant a role is decided by
 *   `authz.forge_permission` and the configured teams.
 */
export function composeHandlerDeps(input: HandlerDepsInput): HandlerDeps {
  const { config, forges, stores, clock, log } = input;
  const threadKeyOf = (pr: { readonly repo: RepoRef; readonly number: number }): string =>
    threadKeyFor(pr, forges.defaultForgeId);

  const settingsFor = (repo: RepoRef): RepoSettings | null => {
    const settings = listedRepo(config, repo) ?? input.ending?.settingsOf(repo);
    const forge = config.forges[repo.forgeId];
    if (settings === undefined || forge === undefined) return null;
    const host = forges.get(repo.forgeId);
    const authz = toAuthzOptions(config, settings);
    const trusted = trustedPeople(config, settings);
    const byRole = optInByRole(authz.command, host.permissionLookup);
    const { publish } = settings.checks;
    return {
      consent: toConsentPolicy(settings, host.capabilities),
      consentContext: {
        isTrustedAuthor: trusted,
        selfAccountIds: ownAccountIds(forge),
        mayOptIn: trusted,
        isListedBotAuthor: (actor) =>
          settings.trust.bot_authors.some((entry) => entry.id === actor.id),
      },
      ...(forge.webhook.enabled
        ? {}
        : { checksLookMs: Math.max(60_000, parseDuration(forge.polling.checks_interval)) }),
      ...(byRole === undefined ? {} : { optInByRole: byRole }),
      authz: authz.command,
      externalReviewerIds: externalReviewerIds(config, settings),
      fixOnChangeRequest: settings.fix.enabled && settings.fix.on_change_request,
      rateLimits: authz.rateLimits,
      denialNotice: authz.denialNotice,
      tags: {
        // Every word by name, so that a new command without a key here does not compile.
        hold: settings.commands.default_hold_words
          ? DEFAULT_COMMAND_TAG_SET.hold
          : settings.commands.hold,
        on: settings.consent.on,
        off: settings.consent.off,
        review: settings.commands.review,
        fix: settings.commands.fix,
        retry: settings.commands.retry,
        extend: settings.commands.extend,
        unhold: settings.commands.unhold,
        clearReview: settings.commands.clear_review,
        acceptBaseLoss: settings.commands.accept_base_loss,
        approve: settings.commands.approve,
      },
      lostBaseChanges: settings.merge.lost_base_changes,
      lostBaseSecondPerson: settings.merge.lost_base_changes_second_person,
      holdMarkers: holdWords(settings.commands.hold, settings.commands.default_hold_words),
      holdEndsWithLine: settings.trust.body_trust !== "none",
      requestsFrom: settings.approval.change_requests,
      markerNamespace: host.capabilities.hiddenMarkers ? settings.markers.prefix : null,
      mentions: settings.mentions,
      ...(publish.enabled ? { reviewCheck: publish.review } : {}),
      // Without a fixer they stay what they are: advice.
      fixesAdvisory: settings.external_review.advisory_findings === "fix" && settings.fix.enabled,
      ...(publish.enabled && publish.clear !== undefined ? { clearCheck: publish.clear } : {}),
      reconcile: {
        settleMs: parseDuration(config.reconcile.settle),
        lookbackMs: parseDuration(config.reconcile.lookback),
      },
      namedBranches: {
        baseBranches: settings.merge.base_branches,
        protectedBranches: settings.merge.protected_branches,
      },
    };
  };

  return {
    forges,
    ...stores,
    permissions: (forgeId) => forges.get(forgeId).permissionLookup,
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
          stopsOf: () => Promise.resolve([]),
        })(pr);
      }
      const host = forges.get(pr.repo.forgeId);
      const labelAppliedBy = host.editHistory?.labelAppliedBy?.bind(host.editHistory);
      const reviewRequestedBy = host.editHistory?.reviewRequestedBy?.bind(host.editHistory);
      const commitsOf = host.prs.commits?.bind(host.prs);
      const branchChanges = host.prs.branchChanges?.bind(host.prs);
      const stableId = host.repo.stableId?.bind(host.repo);
      return createConsentReader({
        ...settings.consentContext,
        ...(settings.optInByRole === undefined ? {} : { optInByRole: settings.optInByRole }),
        policy: settings.consent,
        getPr: (ref) => host.prs.get(ref),
        threadKeyOf,
        commandStore: stores.commandConsent,
        stopsOf: (ref) => activeStops(stores, threadKeyOf(ref)),
        ...(labelAppliedBy === undefined ? {} : { labelAppliedBy }),
        ...(reviewRequestedBy === undefined ? {} : { reviewRequestedBy }),
        ...(commitsOf === undefined ? {} : { commitsOf }),
        ...(branchChanges === undefined ? {} : { branchChanges }),
        ownPushes: (threadKey) => readOwnPushes(stores.effects, threadKey),
        ...(stableId === undefined
          ? {}
          : {
              ownBuildOf: (pull) =>
                ownBuildOf(
                  {
                    ...{ items: stores.builds, stableId },
                    toldOf: ({ ref }) => toldChanges(stores.effects, threadKeyOf(ref)),
                  },
                  pull,
                ),
            }),
      })(pr);
    },
    mayAct: (repo) => grantOf(input, repo),
    modeHolds: (repo) => input.modes.holds(repo),
    settingsFor,
    stages: (repo) => {
      const stages = toReviewStages(config, repo.slug);
      return stages === undefined
        ? { internal: "off", external: "off" }
        : { internal: stages.internal, external: stages.external };
    },
    loopGovernor: input.loopGovernor,
    agentStep: input.agentStep,
    mergeStep: input.mergeStep,
    self: (forgeId) => ({ accountIds: ownAccountIds(config.forges[forgeId]) }),
    clock,
    log,
    metrics: input.metrics,
  };
}

/** The kinds of record that name a commit before Hail pushes it. */
const PUSH_KINDS = [FIX_AUTHOR_EFFECT, UPDATE_PUSH_EFFECT, RESOLVE_PUSH_EFFECT] as const;

/** Hail's records of its pushes to one pull request. */
async function readOwnPushes(
  effects: HandlerStores["effects"],
  threadKey: string,
): Promise<PushRecord[]> {
  const lists = await Promise.all(PUSH_KINDS.map((kind) => effects.list(kind, { threadKey })));
  return lists.flat();
}
