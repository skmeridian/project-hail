import type { z } from "zod";
import { MAINTAINER_FLOOR } from "../schema/access.js";
import type { FailoverEntry, WhenRule } from "../schema/agents.js";
import { failoverId } from "../seats.js";
import { reviewStagesOf, unreviewedMergeRefused } from "../reviewStages.js";
import { COMMENT_HOLD_WORD, DEFAULT_HOLD_WORD, holdsToo } from "../../util/holdTag.js";
import { mentionNameProblem } from "../../util/mentions.js";
import type { repoSettings, root } from "../schema/root.js";

type Root = z.output<typeof root>;
type Settings = z.output<typeof repoSettings>;

/** Whether a word is one that holds by default. No other command may be one, also where they are switched off. */
const isDefaultHoldWord = (word: string): boolean =>
  [COMMENT_HOLD_WORD, DEFAULT_HOLD_WORD].includes(word.toLowerCase());

/** Records a problem at a path inside one repository's settings. */
export type RepoIssueSink = (path: readonly PropertyKey[], message: string) => void;

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The parts of a seat that name agents: a role, or a reviewer that is an agent. */
interface Seat {
  readonly agents: readonly string[];
  readonly failover: readonly FailoverEntry[];
  readonly pinned?: string | undefined;
  readonly when?: readonly WhenRule[];
}

const unknownAgent = "names an agent that is not configured under agents";

/** Every agent a seat names must be configured, and a pinned one must be among its own. */
export function checkSeat(
  seat: Seat,
  agents: Root["agents"],
  report: (path: readonly PropertyKey[], message: string) => void,
): void {
  const known = (agentId: string, path: readonly PropertyKey[]): void => {
    if (!Object.hasOwn(agents, agentId)) report(path, unknownAgent);
  };
  seat.agents.forEach((agentId, index) => {
    known(agentId, ["agents", index]);
  });
  seat.failover.forEach((entry, index) => {
    known(failoverId(entry), ["failover", index]);
  });
  (seat.when ?? []).forEach((rule, ruleIndex) => {
    (rule.agents ?? []).forEach((agentId, index) => {
      known(agentId, ["when", ruleIndex, "agents", index]);
    });
    (rule.failover ?? []).forEach((entry, index) => {
      known(failoverId(entry), ["when", ruleIndex, "failover", index]);
    });
  });
  if (seat.pinned !== undefined && !seat.agents.includes(seat.pinned)) {
    report(["pinned"], "must be one of the role's agents");
  }
}

function checkRoles(settings: Settings, config: Root, report: RepoIssueSink): void {
  const { roles } = settings;
  if (reviewStagesOf(settings).internal !== "off" && roles.review === undefined) {
    report(["roles", "review"], "is required while review is enabled: name the agents that review");
  }
  if (settings.fix.enabled && roles.fix === undefined) {
    report(["roles", "fix"], "is required while fix is enabled: name the agents that fix");
  }
  for (const name of ["review", "fix", "resolve", "plan", "build"] as const) {
    const role = roles[name];
    if (role === undefined) continue;
    checkSeat(role, config.agents, (path, message) => {
      report(["roles", name, ...path], message);
    });
  }
}

function checkExternalReview(
  settings: Settings,
  config: Root,
  forge: Root["forges"][string] | undefined,
  report: RepoIssueSink,
): void {
  const chain = settings.external_review;
  chain.reviewers.forEach((reviewerId, index) => {
    const reviewer = config.reviewers[reviewerId];
    if (!Object.hasOwn(config.reviewers, reviewerId) || reviewer === undefined) {
      report(
        ["external_review", "reviewers", index],
        "names a reviewer that is not configured under reviewers",
      );
    } else if (
      reviewer.type !== "agent" &&
      reviewer.summon_identity === "operator" &&
      forge?.operator_token === undefined
    ) {
      report(
        ["external_review", "reviewers", index],
        "summons as the operator, but the repository's forge has no operator_token",
      );
    }
  });
  if (chain.rotate_every_rounds > 0 && chain.mode !== "all") {
    report(
      ["external_review", "rotate_every_rounds"],
      "asks one reviewer per commit, so any and quorum have no meaning with it; leave mode out",
    );
  }
  if (new Set(chain.reviewers).size !== chain.reviewers.length) {
    report(["external_review", "reviewers"], "lists a reviewer more than once");
  }
  if ((chain.mode === "quorum") !== (chain.quorum !== undefined)) {
    report(
      ["external_review", "quorum"],
      "is required in quorum mode and not allowed in any other",
    );
  } else if (chain.quorum !== undefined && chain.quorum > chain.reviewers.length) {
    report(
      ["external_review", "quorum"],
      "is larger than the number of reviewers, so it could never be met",
    );
  }
}

/**
 * Which review stages run. Fails closed: a contradiction is an error, an
 * external stage needs a reviewer, and merging while no stage is `required`
 * needs an explicit `merge.allow_unreviewed`.
 */
function checkReviewStages(settings: Settings, report: RepoIssueSink): void {
  const { review, merge } = settings;
  if (!review.enabled && review.internal !== undefined && review.internal !== "off") {
    report(["review", "enabled"], "contradicts review.internal; set only review.internal");
  }
  const stages = reviewStagesOf(settings);
  if (stages.external !== "off" && settings.external_review.reviewers.length === 0) {
    report(
      ["review", "external"],
      "needs at least one reviewer in external_review.reviewers; name one, or set it to off",
    );
  }
  const mergeWrites = merge.mode !== "manual" && merge.mode !== "dry-run";
  if (unreviewedMergeRefused(stages, { allowUnreviewed: merge.allow_unreviewed, mergeWrites })) {
    report(
      ["merge", "allow_unreviewed"],
      "must be true to merge while neither review.internal nor review.external is required (an advisory review blocks nothing); set it, make a review required, or use merge.mode manual or dry-run",
    );
  }
}

/**
 * What publishing the check of the reviews needs. An error and not a
 * warning: where a rule asks for the check, no pull request could ever merge.
 */
function checkPublishing(
  settings: Settings,
  forge: Root["forges"][string] | undefined,
  report: RepoIssueSink,
): void {
  const at = ["checks", "publish", "enabled"];
  const { enabled, review, clear } = settings.checks.publish;
  if (!enabled && clear !== undefined) {
    report(["checks", "publish", "clear"], "needs checks.publish.enabled: true");
  }
  if (!enabled || forge === undefined) return;
  if (forge.kind !== "github" || forge.auth.type !== "app") {
    report(at, "needs a GitHub App (forges.<id>.auth.type: app); nobody else can publish a check");
  }
  if (reviewStagesOf(settings).internal !== "required") {
    report(at, "needs review.internal: required; the check says that this review passed");
  }
  if (clear === review) {
    report(["checks", "publish", "clear"], "must differ from checks.publish.review");
  }
}

/** Names that the repository's code host could not turn into a mention. */
function checkMentions(
  settings: Settings,
  forge: Root["forges"][string] | undefined,
  report: RepoIssueSink,
): void {
  if (forge === undefined) return;
  for (const [key, target] of [
    ["people", "person"],
    ["teams", "team"],
  ] as const) {
    settings.mentions[key].forEach((name, index) => {
      const problem = mentionNameProblem(forge.kind, target, name);
      if (problem !== null) report(["mentions", key, index], `${problem}, on ${forge.kind}`);
    });
  }
}

/**
 * Rules that span several settings of one repository's resolved view. Pure;
 * it only records problems. They run on the resolved view because an
 * override may break a rule that `defaults` alone satisfies.
 */
export function checkRepo(
  settings: Settings,
  config: Root,
  forge: Root["forges"][string] | undefined,
  report: RepoIssueSink,
): void {
  const { roles, forge_permission: forgePermission, permissions } = settings.authz;
  const named =
    (settings.trust.maintainers?.length ?? 0) +
    roles.maintainer.users.length +
    roles.maintainer.teams.length;
  const fromForge =
    forgePermission.enabled &&
    [forgePermission.admin, forgePermission.maintain, forgePermission.write].includes("maintainer");
  if (named === 0 && !fromForge) {
    report(
      ["trust", "maintainers"],
      "is required and has no default: list the accounts whose pull requests Hail may act on",
    );
  }
  const contributorSource =
    roles.contributor.users.length + roles.contributor.teams.length > 0 || forgePermission.enabled;
  if (settings.trust.command_authors !== undefined && contributorSource) {
    report(
      ["trust", "command_authors"],
      "is shorthand that cannot be combined with other contributor sources; use authz.roles and authz.permissions",
    );
  }
  for (const [action, role] of Object.entries(permissions)) {
    if (role === "contributor" && MAINTAINER_FLOOR.includes(action)) {
      report(["authz", "permissions", action], "cannot be below maintainer");
    }
  }
  checkRoles(settings, config, report);
  checkReviewStages(settings, report);
  checkPublishing(settings, forge, report);
  checkExternalReview(settings, config, forge, report);
  checkMentions(settings, forge, report);

  if (
    settings.consent.mode === "reviewer" &&
    forge !== undefined &&
    forge.bot_login === undefined
  ) {
    report(["consent", "mode"], "reviewer consent needs bot_login on the repository's forge");
  }

  const { commands, consent } = settings;
  const tags: [string, string][] = [
    ["consent.off", consent.off],
    ["consent.on", consent.on],
    ["commands.fix", commands.fix],
    ["commands.review", commands.review],
    ["commands.retry", commands.retry],
    ["commands.extend", commands.extend],
    ["commands.approve", commands.approve],
    ["commands.answer", commands.answer],
    ["commands.hold", commands.hold],
    ["commands.unhold", commands.unhold],
    ["commands.clear_review", commands.clear_review],
    ["commands.accept_base_loss", commands.accept_base_loss],
    ["commands.waive", commands.waive],
    ["commands.require_evidence", commands.require_evidence],
  ];
  const firstUse = new Map<string, string>();
  for (const [name, value] of tags) {
    const earlier = firstUse.get(value.toLowerCase());
    if (earlier === undefined) firstUse.set(value.toLowerCase(), name);
    else report(name.split("."), `uses the same tag as ${earlier}; every tag must be distinct`);
    if (name !== "commands.hold" && isDefaultHoldWord(value)) {
      report(
        name.split("."),
        `is ${value}, a word that holds a pull request by default; choose another word`,
      );
    }
  }

  // What Hail writes itself starts a hidden comment with the prefix; a hold is read there too.
  const others = tags.filter(([, value]) => value.toLowerCase() !== commands.hold.toLowerCase());
  for (const [name, value] of [
    ...others,
    ["markers.prefix", `${settings.markers.prefix}:`],
  ] as const) {
    if (holdsToo(value, commands.hold)) {
      report(
        ["commands", "hold"],
        `is ${commands.hold}, and ${name} begins with it, so each use of that would also place a hold; choose another word for one of the two`,
      );
    } else if (
      commands.default_hold_words &&
      !isDefaultHoldWord(value) &&
      [COMMENT_HOLD_WORD, DEFAULT_HOLD_WORD].some((word) => holdsToo(value, word))
    ) {
      report(
        name.split("."),
        `begins with ${COMMENT_HOLD_WORD} or ${DEFAULT_HOLD_WORD}, which hold a pull request while commands.default_hold_words is true; choose another word`,
      );
    }
  }

  if (!commands.default_hold_words && isDefaultHoldWord(commands.hold)) {
    report(
      ["commands", "default_hold_words"],
      `can be false only when commands.hold is another word than ${COMMENT_HOLD_WORD} and ${DEFAULT_HOLD_WORD}`,
    );
  }

  settings.security.vulnerabilities.sources.forEach((source, index) => {
    if (source.type !== "command") return;
    if ((source.format === undefined) === (source.mapping === undefined)) {
      report(
        ["security", "vulnerabilities", "sources", index],
        "must set exactly one of format and mapping",
      );
    }
  });
  const riskIds = settings.security.risky_changes.map((rule) => rule.id);
  riskIds.forEach((ruleId, index) => {
    if (riskIds.indexOf(ruleId) !== index) {
      report(
        ["security", "risky_changes", index, "id"],
        "is used by an earlier rule; ids must be unique",
      );
    }
  });

  if (!isTimeZone(settings.merge.timezone)) {
    report(["merge", "timezone"], "is not a known IANA time zone");
  }
  if (settings.merge.mode === "manual" && settings.merge.delete_branch) {
    report(["merge", "delete_branch"], "has no effect in manual mode, where a human merges");
  }
  if (settings.fix.decide_first && settings.fix.decide_first_models.length === 0) {
    report(
      ["fix", "decide_first_models"],
      "is required when fix.decide_first is true: name the models this step may run with",
    );
  }
  checkBuild(settings, report);
}

/**
 * The build label must not be the pull request opt-in label, a labels-mode
 * approval must name a label, and the ranking labels must differ. The mode
 * and the lists can be set in different places, so this runs on the merge.
 */
function checkBuild(settings: Settings, report: RepoIssueSink): void {
  const { build, consent } = settings;
  if (
    (consent.mode === "auto" || consent.mode === "label") &&
    consent.label.toLowerCase() === build.label.toLowerCase()
  ) {
    report(["build", "label"], "must differ from the pull request opt-in label");
  }
  if (build.plan_approval.mode === "labels" && build.plan_approval.labels.length < 1) {
    report(["build", "plan_approval", "labels"], "must name at least one label");
  }
  const seen = new Set<string>();
  const take = (name: string, path: readonly PropertyKey[]): void => {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      report(path, "is also used earlier in the build order; ranking labels must differ");
    } else {
      seen.add(key);
    }
  };
  build.order.priorities.forEach((name, index) => {
    take(name, ["build", "order", "priorities", index]);
  });
  if (build.order.top !== undefined) take(build.order.top, ["build", "order", "top"]);
  take(build.order.bug, ["build", "order", "bug"]);
}
