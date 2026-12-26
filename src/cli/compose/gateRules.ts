import { UNREAD_RULES } from "../../config/checks/noEffect.js";
import type { RepoConfig } from "../../config/types.js";
import type { BotAccounts } from "../../forge/types.js";
import type { GateRuleFacts, GateSetup } from "../../pipeline/handlers/gateFacts.js";
import type { AnyPredicate } from "../../pipeline/gate/evaluate.js";
import type { Notice, Readable } from "../../pipeline/types.js";
import {
  applyNoticeTemplates,
  riskyChangePredicate,
  ruleAdvisories,
  ruleNoticePolicy,
  RULES,
  toRulePredicates,
} from "../../policy/index.js";
import type { RuleCommit, RulesConfig, RuleWaiver } from "../../policy/index.js";
import { RISKY_WORDING, riskyHits } from "./riskyHits.js";

/** No waive command in the wording: this build has none. */
const WORDING = [ruleNoticePolicy(), RISKY_WORDING];

/**
 * The rules this build evaluates for a repository. Pure.
 *
 * Invariant: `approval.human_approvals` is the rule `human-approvals` with
 * that count. Where both are set the higher count holds, so neither place can
 * lower the other.
 */
export function composedRules({ rules, approval }: RepoConfig): RulesConfig {
  const read: RulesConfig = Object.fromEntries(
    Object.entries(rules).filter(([id]) => !UNREAD_RULES.includes(id)),
  );
  const count = approval.human_approvals;
  if (count === 0) return read;
  const own = read["human-approvals"];
  const asked = typeof own === "object" && own.mode === "required" ? Number(own["count"]) : 0;
  return { ...read, "human-approvals": { mode: "required", count: Math.max(count, asked) } };
}

const watchesRisk = ({ security }: RepoConfig): boolean =>
  security.risky_changes.some(({ action }) => action === "require-approval");

/** Whether a rule that is on for the repository, or a risky change, reads `need`. Pure. */
export function rulesRead(repo: RepoConfig, need: "files" | "approval"): boolean {
  if (watchesRisk(repo)) return true;
  const on = composedRules(repo);
  return RULES.some(({ id, needs }) => {
    const rule = on[id];
    const mode = typeof rule === "string" ? rule : rule?.mode;
    return needs.includes(need) && mode !== undefined && mode !== "off";
  });
}

/** A stop notice with the rule's own wording after what was found: the finding says how much is missing. */
function worded(notice: Notice): Notice {
  const { why, actions } = applyNoticeTemplates(notice, WORDING);
  return { ...notice, actions, why: why === notice.why ? why : `${notice.why} ${why}` };
}

/**
 * What the rules and the risky changes of a repository add to one gate
 * decision, on the facts read for it. A wait for an approval comes last: it
 * must not hide something the author can put right now.
 */
export function gateRules(
  repo: RepoConfig,
  facts: GateRuleFacts,
  bots: BotAccounts,
): Required<Pick<GateSetup, "advisories" | "notice">> & {
  readonly required: readonly AnyPredicate[];
} {
  const { required, advisory } = toRulePredicates(composedRules(repo), {
    ...{ head: facts.head, files: facts.files, bots },
    // Read by the policy module's own readers; the pipeline only carries them.
    commits: facts.commits as Readable<readonly RuleCommit[]>,
    waivers: facts.waivers as Readable<readonly RuleWaiver[]>,
  });
  return {
    required: [
      ...required,
      ...(watchesRisk(repo)
        ? [riskyChangePredicate(riskyHits(repo.security, facts), bots, facts.head)]
        : []),
    ],
    // Fixed wording only: a finding can quote a file name.
    advisories: (snapshot) =>
      ruleAdvisories(advisory, snapshot).map(({ reason, head, what, why, actions }) => ({
        ...{ reason, head, what, why, actions },
      })),
    notice: worded,
  };
}
