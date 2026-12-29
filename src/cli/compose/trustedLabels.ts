/**
 * Which pull-request labels may choose a `when` rule. A label counts when a
 * person who may command the role set it. One present wanted label whose
 * author cannot be read makes the whole answer null, so no later rule wins
 * on a label that was not judged. The code host saying nothing does the same.
 */
import { readRole } from "../../authz/roleReader.js";
import { roleAtLeast } from "../../authz/matrix.js";
import type { Action, Role, RoleResolution } from "../../authz/types.js";
import { toAuthzOptions } from "./access.js";
import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import type { CodeHost, ConsentGrant, ForgeRegistry, PullRequest } from "../../forge/types.js";

/** One label the pull request carries that a rule names. */
export interface LabelFact {
  readonly label: string;
  /**
   * `true`: a person with enough rights set it. `false`: a known account that
   * may not. `null`: who set it cannot be read, or a too-low role might still rise.
   */
  readonly granted: boolean | null;
}

/**
 * Whether this resolution may choose a rule. Null when an unread source could
 * still raise a role that is below the minimum.
 */
export function labelGrant(
  resolution: Pick<RoleResolution, "role" | "unreadable">,
  minimum: Role,
): boolean | null {
  if (roleAtLeast(resolution.role, minimum)) return true;
  if (resolution.unreadable.length > 0) return null;
  return false;
}

/**
 * Labels that may choose a rule. Null when any present wanted label is
 * unattributable, so the role's own list is used for every rule.
 */
export function trustedLabelNames(
  pullLabels: readonly string[],
  wanted: readonly string[],
  facts: readonly LabelFact[] | null,
): readonly string[] | null {
  if (facts === null) return null;
  const wantedFold = wanted.map((label) => label.toLowerCase());
  const granted: string[] = [];
  for (const label of pullLabels) {
    if (!wantedFold.includes(label.toLowerCase())) continue;
    const fact = facts.find((one) => one.label === label);
    if (fact === undefined || fact.granted === null) return null;
    if (fact.granted) granted.push(label);
  }
  return granted;
}

/** `command.review` for a read, `command.fix` for a write. The matrix default is maintainer. */
function commandFor(role: string): Action {
  if (role === "fix" || role === "build" || role === "resolve") return "command.fix";
  return "command.review";
}

async function judgeGrant(
  host: CodeHost,
  pull: PullRequest,
  grant: ConsentGrant,
  config: HailConfig,
  role: string,
): Promise<boolean | null> {
  const repoConfig = configFor(config, pull.ref.repo.slug);
  if (repoConfig === undefined || repoConfig.forge !== pull.ref.repo.forgeId) return null;
  const options = toAuthzOptions(config, repoConfig);
  const action = commandFor(role);
  const { resolution } = await readRole(host.permissionLookup, options.command.sources, {
    actor: {
      id: grant.actor.id,
      login: grant.actor.login,
      ...(grant.actor.isBot === undefined ? {} : { isBot: grant.actor.isBot }),
    },
    repo: pull.ref.repo,
  });
  return labelGrant(resolution, options.command.matrix[action]);
}

/**
 * The port the agent step calls. Null when the host cannot say, a read throws,
 * or one matching label cannot be attributed.
 */
export function createTrustedLabels(
  config: HailConfig,
  forges: ForgeRegistry,
): (
  threadKey: string,
  role: string,
  wanted: readonly string[],
) => Promise<readonly string[] | null> {
  return async (threadKey, role, wanted) => {
    if (wanted.length === 0) return [];
    return readTrustedLabels(config, forges, threadKey, role, wanted);
  };
}

async function readTrustedLabels(
  config: HailConfig,
  forges: ForgeRegistry,
  threadKey: string,
  role: string,
  wanted: readonly string[],
): Promise<readonly string[] | null> {
  const pr = prRefFromThreadKey(threadKey, forges.defaultForgeId);
  if (pr === null) return null;
  let host: CodeHost;
  try {
    host = forges.get(pr.repo.forgeId);
  } catch {
    return null;
  }
  const appliedBy = host.editHistory?.labelAppliedBy?.bind(host.editHistory);
  if (appliedBy === undefined) return null;
  let pull: PullRequest;
  try {
    pull = await host.prs.get(pr);
  } catch {
    return null;
  }
  const wantedFold = wanted.map((label) => label.toLowerCase());
  const facts: LabelFact[] = [];
  for (const label of pull.labels) {
    if (!wantedFold.includes(label.toLowerCase())) continue;
    let grant: ConsentGrant | null;
    try {
      grant = await appliedBy({ kind: "pr", ...pr }, label);
    } catch {
      return null;
    }
    if (grant === null) return null;
    let granted: boolean | null;
    try {
      granted = await judgeGrant(host, pull, grant, config, role);
    } catch {
      return null;
    }
    facts.push({ label, granted });
  }
  return trustedLabelNames(pull.labels, wanted, facts);
}
