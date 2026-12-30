import { unreadableRefusals, unreadRules } from "../../config/checks/noEffect.js";
import { configFor } from "../../config/resolve.js";
import type { HailConfig, RepoConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import { killSwitchOn } from "../../core/killSwitch.js";
import type { Clock, EffectLedger, Logger, RuntimeConfigStore } from "../../core/types.js";
import { createUsageLedger } from "../../core/usageStore.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type {
  BotAccounts,
  CheckRun,
  ForgeRegistry,
  PullRequest,
  RepoRef,
  RequiredChecks,
} from "../../forge/types.js";
import type { ChecksVerdict } from "../../pipeline/checks/index.js";
import { createBudgetPolicy, NO_ESTIMATE } from "../../pipeline/budget.js";
import type { AnyPredicate } from "../../pipeline/gate/evaluate.js";
import { signaturesAsked } from "../../pipeline/gate/hostRules.js";
import { DEFAULT_GATE_CONFIG } from "../../pipeline/gate/inputs.js";
import type { ChecksInput, HostRules } from "../../pipeline/gate/inputs.js";
import { UNIVERSAL_PREDICATES } from "../../pipeline/gate/predicates.js";
import { startOfOwnPush } from "../../pipeline/handlers/fixAuthor.js";
import { attempt } from "../../pipeline/handlers/gateFacts.js";
import type { GateFactSources, MergeStepPorts } from "../../pipeline/handlers/gateFacts.js";
import type { MergeLineStore } from "../../pipeline/ordering/line.js";
import { gateForMerge, needsUpToDate } from "../../pipeline/merge/eligibility.js";
import type { BodyTrust, Readable } from "../../pipeline/types.js";
import { distrustedAccounts, listedBots, trustedPeople, trustedPeopleIds } from "./access.js";
import type { SecretValueRegistry } from "../../secrets/registry.js";
import { parseDuration } from "../../util/duration.js";
import { toCheckLogSettings } from "./agentSettings.js";
import { trustOfBody } from "./bodyTrust.js";
import { composeExternalReviewers } from "./externalReviewers.js";
import { gateRules, rulesRead } from "./gateRules.js";
import { toBudgetRules, toExhaustionConfig, toMergeConfig, toMergeOrder } from "./loop.js";
import { ownCheckOf, withoutOwnCheck } from "./ownCheck.js";
import { hiddenRules, queueChecksAt, requiredChecksOf, unboundChecks } from "./requiredChecks.js";
import { toGateReviewConfig } from "./review.js";
import { ruleCommits } from "./ruleCommits.js";

/** Thrown when the gate stage needs something this build does not compose. */
export class GatePartUnavailableError extends Error {
  constructor(part: string) {
    super(`this build does not compose ${part}`);
    this.name = "GatePartUnavailableError";
  }
}

/** What the composition root hands to {@link composeGateStep}. */
export interface GateStepInput {
  readonly config: HailConfig;
  /** The guarded hosts, the same objects the handlers get. */
  readonly forges: ForgeRegistry;
  readonly db: Db;
  /** Where Hail recorded its own pushes. */
  readonly effects: Pick<EffectLedger, "get">;
  readonly clock: Clock;
  readonly log: Logger;
  /** The scans of a pull request's head (`composeScans`). */
  readonly scans: Pick<GateFactSources, "scans" | "runScans" | "unpushedVulns">;
  /** Where an operator stops all merging (`hail kill-switch`). Read at every merge decision. */
  readonly runtimeConfig: Pick<RuntimeConfigStore, "get">;
  /** Finds known credentials in the output of a check before a notice quotes it. */
  readonly registry: Pick<SecretValueRegistry, "spans">;
  /** The pull requests that are ready to merge. */
  readonly mergeLine: MergeLineStore;
  /**
   * The prompt of a review. Every worker needs it, also one that runs no
   * agent: the external stage decides from the whole setup who is asked.
   */
  readonly reviewerTemplate: string;
}

/**
 * The settings of a repository that add a merge condition this build does
 * not evaluate yet, by configuration key. Pure.
 */
export function uncomposedConditions(config: HailConfig, repo: RepoConfig): string[] {
  const required = Object.entries(repo.rules)
    .filter(([id]) => unreadRules(repo, config).includes(id))
    .filter(([, rule]) => (typeof rule === "string" ? rule : rule?.mode) === "required")
    .map(([id]) => `rules.${id}`);
  return [
    ...(config.policy.plugins.length > 0 ? ["policy.plugins"] : []),
    ...required.sort(),
    ...(unreadableRefusals(repo.gate.on_unreadable).length > 0 ? ["gate.on_unreadable"] : []),
  ];
}

/**
 * Whether anything configured for a repository can ask for a human approval:
 * a plugin, which can bring rules of its own, a rule of the catalogue that
 * reads approvals, the approval count, or a risky change. Pure.
 */
export function asksForApproval(config: HailConfig, repo: RepoConfig): boolean {
  return rulesRead(repo, "approval") || config.policy.plugins.length > 0;
}

/** Blocks while the configuration asks for a condition nobody evaluates. */
function allConditionsComposed(missing: readonly string[]): AnyPredicate {
  return {
    id: "conditions-composed",
    inputs: [],
    check: () =>
      missing.length === 0
        ? "pass"
        : {
            predicate: "conditions-composed",
            reason: "condition-not-composed",
            message: `The configuration requires conditions this build does not check yet: ${missing.join(", ")}.`,
            stop: "refuse",
          },
    onUnreadable: "refuse",
    onFail: "refuse",
    recheckAtMerge: true,
  };
}

/**
 * The workflow files behind the results that do not count, and what is true of
 * all of them. Pure.
 *
 * That only the compared branch moved on is said just for a pull request into
 * that branch: for any other one it helps nobody to bring in the base.
 */
function otherWorkflowOf(
  absent: ChecksVerdict["absent"],
  baseBranch: string,
): NonNullable<ChecksInput["otherWorkflow"]> {
  const found = absent.flatMap(({ otherWorkflow }) => otherWorkflow ?? []);
  const paths = [...new Set(found.map(({ path }) => path))].sort();
  const branch = found[0]?.branch;
  const ownBase = branch === baseBranch;
  const behind = ownBase && found.every(({ changedBy }) => changedBy === "branch");
  return {
    paths,
    ...(branch === undefined ? {} : { branch }),
    ownBase,
    why: found.some(({ changedBy }) => changedBy === "head")
      ? "changed"
      : behind
        ? "outdated"
        : "differs",
  };
}

/** What the required checks said, before the settings let anything pass. Pure. */
function resultsOf(
  checks: ChecksVerdict["checks"],
  queueOnly: readonly string[],
): NonNullable<ChecksInput["results"]> {
  if (checks.length === 0) return "none";
  const rest = checks.filter(({ state }) => state !== "success");
  if (rest.length === 0) return "success";
  return rest.every(({ name, state }) => state === "skipped" && queueOnly.includes(name))
    ? "success-or-queue"
    : "other";
}

/** The checks module's verdict for the head of `pull`, from the results read just now. Pure. */
export function checksInputOf(
  repo: RepoConfig,
  pull: PullRequest,
  runs: Readable<readonly CheckRun[]>,
  host: Readable<RequiredChecks> | null = null,
): Omit<ChecksInput, "hostRules"> {
  const { head, verdict, reason, transient, absent, waiting, checks } = requiredChecksOf(
    repo,
    pull.headSha,
    runs,
    host,
  );
  const unbound = reason === "required-unbound" ? unboundChecks(absent, runs, head) : null;
  const stated = host?.ok === true ? host.value : null;
  const unread = stated?.unread ?? null;
  const unevaluated = reason === "required-workflow" || reason === "unknown-rule";
  return {
    ...{ head, verdict, reason, results: resultsOf(checks, repo.checks.queue_only) },
    ...(unbound === null ? {} : { unbound }),
    ...(transient === true ? { transient } : {}),
    ...(waiting.some((check) => check.awaitsPerson) ? { awaitsPerson: true } : {}),
    ...(reason === "required-unread" && unread !== null ? { unread: unread.parts } : {}),
    ...(reason === "checks-other-workflow"
      ? { otherWorkflow: otherWorkflowOf(absent, pull.baseBranch) }
      : {}),
    ...(unevaluated ? { unevaluated: stated?.unevaluated ?? [] } : {}),
  };
}

/**
 * Reads what the code host requires for the base branch of a pull request,
 * now. Null when the host cannot tell.
 *
 * Invariant: asked whatever `checks.use_branch_protection` says. That setting
 * is about the host's checks; the rules about the merge itself hold without it.
 *
 * Rules that could not be read are logged once per process, branch and set
 * of rules (`checks.required_unread`). Forgetting that it was said only
 * repeats the line.
 */
function hostRequirements(forges: ForgeRegistry, log: Logger) {
  const said = new Set<string>();
  return async (repo: RepoConfig, pull: PullRequest): Promise<Readable<RequiredChecks> | null> => {
    const { checks } = forges.get(pull.ref.repo.forgeId);
    if (checks.requiredFor === undefined) return null;
    const ask = checks.requiredFor.bind(checks);
    const answer = await attempt(() => ask(pull.ref.repo, pull.baseBranch));
    const unread = answer.ok ? answer.value.unread : null;
    if (unread === null) return answer;
    const fields = {
      repo: repo.slug,
      branch: pull.baseBranch,
      unread: unread.parts.map((part) => part.rules),
    };
    const key = JSON.stringify([fields, unread.mayBypass]);
    if (!said.has(key)) {
      said.add(key);
      log.event("checks.required_unread", { ...fields, mayBypass: unread.mayBypass ?? "unknown" });
    }
    return answer;
  };
}

/**
 * Trust of a pull request body by its last editor, with the holds written in
 * it. Pure. A hold whose line is gone is not in here: the handlers add what the
 * hold store has on record (`holds.ts`).
 */
export function bodyTrustOf(config: HailConfig, repo: RepoConfig, pull: PullRequest): BodyTrust {
  return trustOfBody(config, repo, pull);
}

/**
 * What the external review stage and the merge gate decide from, built from
 * the validated configuration.
 *
 * Invariants:
 * - A fact is read now or reported as unreadable. A configured condition
 *   that is not composed (a policy plugin, a rule about commits on a code
 *   host whose commits are not read) blocks with a notice that names it.
 * - The optional rules judge the facts read for this one decision, after
 *   every condition that is always on.
 * - The external reviewers are built here, so a definition that cannot work
 *   stops the start ({@link composeExternalReviewers}).
 * - A budget stops a merge only when it is exhausted and its policy ends in
 *   `stop`; one that pauses agents holds back agents only.
 */
export function composeGateStep(input: GateStepInput): MergeStepPorts {
  const { config, forges, db, clock } = input;
  const externalReviewOf = composeExternalReviewers(config, input.reviewerTemplate);
  const requiredByHost = hostRequirements(forges, input.log);
  const listed = (repo: RepoRef): RepoConfig => {
    const found = configFor(config, repo.slug);
    if (found?.forge !== repo.forgeId) throw new GatePartUnavailableError("an unlisted repository");
    return found;
  };
  const usage = createUsageLedger(db, config.default_forge);
  const budgets = createBudgetPolicy(toBudgetRules(config), usage);
  const { policies } = toExhaustionConfig(config);
  const stops = (scope: string): boolean =>
    policies?.[`budget.${scope}` as keyof typeof policies]?.at(-1)?.do === "stop";

  const rulesOf = async (
    pull: PullRequest,
    host: Readable<RequiredChecks> | null,
  ): Promise<HostRules> => {
    if (host === null) return { state: "not-asked" };
    if (!host.ok) return { state: "unread", cause: host };
    const { leftToHost: sources = [] } = host.value;
    const approvals = sources.some(
      ({ terms }) => (terms?.approvals ?? 0) > 0 || terms?.codeOwners === true,
    );
    const { prs } = forges.get(pull.ref.repo.forgeId);
    const ask = prs.lastPusher?.bind(prs);
    const lastPusher = approvals && ask !== undefined ? await attempt(() => ask(pull)) : null;
    const list = prs.unsignedCommits?.bind(prs);
    const unsigned =
      signaturesAsked(sources) && list !== undefined ? await attempt(() => list(pull)) : null;
    const hidden = hiddenRules(host.value);
    const { conversations } = host.value;
    const { repo } = pull.ref;
    // Nothing is merged in shadow mode, so there it stays an open condition of the decision.
    const shadow = writeModeOf(forges.get(repo.forgeId), repo) === "shadow";
    return {
      ...{ state: "read", sources, hidden, lastPusher, unsigned },
      ...(host.value.pushUnknown === true ? { pushUnknown: shadow ? "leave-open" : "refuse" } : {}),
      ...(conversations === undefined ? {} : { conversations }),
    };
  };

  const bots = (repo: RepoRef): BotAccounts => {
    const forge = config.forges[repo.forgeId];
    if (forge === undefined) return { ids: [], logins: [] };
    const found = configFor(config, repo.slug);
    if (found === undefined || found.forge !== repo.forgeId) return listedBots(forge);
    return distrustedAccounts(config, found);
  };

  const facts: GateFactSources = {
    checks: async (pull, runs) => {
      const repo = listed(pull.ref.repo);
      const own = await ownCheckOf(forges.get(pull.ref.repo.forgeId), repo);
      const host = await requiredByHost(repo, pull);
      const left = withoutOwnCheck(own, { repo, runs, host });
      const input = checksInputOf(left.repo, pull, left.runs, left.host);
      return { ...input, hostRules: await rulesOf(pull, host) };
    },
    ...input.scans,
    budget: async (threadKey) => {
      const ref = prRefFromThreadKey(threadKey, forges.defaultForgeId);
      if (ref === null) throw new GatePartUnavailableError("budgets of an unreadable thread key");
      const names = await usage.currentNames(threadKey, ref.repo.slug);
      const decision = await budgets.check(names, NO_ESTIMATE, clock.now());
      const exhausted = decision.kind === "stop" ? decision.exhausted : [];
      const statuses = [...exhausted, ...decision.warnings, ...decision.clear];
      const stopped = exhausted.some(({ limit }) => stops(limit.scope));
      return { stopped, statuses };
    },
    body: (pull) => Promise.resolve(bodyTrustOf(config, listed(pull.ref.repo), pull)),
    titleTrusted: async (pull) => {
      // Absent where the code host does not say who changed a title: then nobody is trusted with it.
      const editors = await forges.get(pull.ref.repo.forgeId).editHistory?.lastEditors({
        kind: "pr",
        ...pull.ref,
      });
      const editor = editors?.title ?? null;
      return editor !== null && trustedPeople(config, listed(pull.ref.repo))(editor);
    },
    asksForApproval: (repo) => asksForApproval(config, listed(repo)),
    rulesRead: (repo, need) => rulesRead(listed(repo), need),
    ruleCommits: async (pull, threadKey) => {
      const { prs } = forges.get(pull.ref.repo.forgeId);
      if (prs.commits === undefined) {
        throw new GatePartUnavailableError("the commits of a pull request on this code host");
      }
      const start = (head: string) => startOfOwnPush(input.effects, threadKey, head);
      return ruleCommits(await prs.commits(pull), start);
    },
    needsUpToDate: (repo) => needsUpToDate(toMergeConfig(config, listed(repo), clock.now())),
    baseBranches: (repo) => listed(repo).merge.base_branches,
    trustedIds: (repo) => trustedPeopleIds(config, listed(repo)),
    bots,
    queueChecks: (repo, commit, baseBranch) =>
      queueChecksAt(forges.get(repo.forgeId), listed(repo), repo, commit, baseBranch),
    queueRerun: (repo) => {
      const { rerun, wait_timeout } = listed(repo).checks;
      return { maxRounds: rerun.infrastructure, waitMs: parseDuration(wait_timeout) };
    },
    checkLog: (repo) => toCheckLogSettings(listed(repo), input.registry),
    killSwitch: () => killSwitchOn(input.runtimeConfig),
  };

  return {
    mergeLine: input.mergeLine,
    facts,
    externalReview: (ref) => externalReviewOf(listed(ref)),
    gateFor: (ref, ruleFacts) => {
      const repo = listed(ref);
      const { required, advisories, notice } = gateRules(repo, ruleFacts, bots(ref));
      const merge = toMergeConfig(config, repo, clock.now());
      const { capabilities } = forges.get(ref.forgeId);
      const base = { ...DEFAULT_GATE_CONFIG, ...toGateReviewConfig(config, repo.slug) };
      return {
        ...{ merge, advisories, notice, order: toMergeOrder(repo) },
        // The strategy is the configured one; the forge refuses it at the merge if it does not accept it.
        capabilities: {
          strategies: [merge.strategy],
          autoMerge: false,
          mergeQueue: capabilities.mergeQueue,
          headGuard: capabilities.mergeHeadGuard,
        },
        gate: gateForMerge(
          merge,
          {
            ...base,
            fixOnRedChecks: repo.fix.enabled,
            lostBaseChanges: repo.merge.lost_base_changes,
          },
          [
            ...UNIVERSAL_PREDICATES,
            allConditionsComposed(uncomposedConditions(config, repo)),
            ...required,
          ],
        ),
      };
    },
  };
}
