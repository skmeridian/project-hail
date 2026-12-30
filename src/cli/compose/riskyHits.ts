import type { GateRuleFacts } from "../../pipeline/handlers/gateFacts.js";
import { noResultYet, SCRIPTS_PENDING } from "../../pipeline/gate/predicates.js";
import type { LoadedPolicy, RiskyChangeHit } from "../../policy/index.js";
import type { SecuritySection } from "../../security/fromConfig.js";
import { securitySettingsFromConfig } from "../../security/fromConfig.js";
import { evaluateRiskyChanges, needsCiScripts } from "../../security/riskyChanges.js";
import type { RiskRule } from "../../security/riskyChanges.js";

/** What a rule about CI files is told about the scripts they call. */
type Scripts =
  | { readonly kind: "untouched" | "unknown" }
  | { readonly kind: "touched"; readonly paths: readonly string[] }
  | { readonly kind: "awaited"; readonly awaits: NonNullable<RiskyChangeHit["awaits"]> };

function scriptsFor(rule: RiskRule, { head, scripts }: GateRuleFacts): Scripts {
  if (!needsCiScripts(rule)) return { kind: "untouched" };
  if (scripts === undefined || scripts.head !== head) return { kind: "unknown" };
  switch (scripts.outcome) {
    case "clean":
      return { kind: "untouched" };
    case "blocked":
      return { kind: "touched", paths: scripts.found ?? [] };
    case "pending": {
      const message = noResultYet("check for changed scripts that CI calls", scripts);
      return { kind: "awaited", awaits: { reason: SCRIPTS_PENDING, message } };
    }
    case "unreadable":
    case "not-scanned":
      return { kind: "unknown" };
  }
}

/**
 * The `security.risky_changes` rules with `require-approval` that apply to
 * one head, for `riskyChangePredicate`. Pure.
 *
 * Invariants:
 * - A rule counts as matching unless the facts show that it does not. An
 *   unreadable file list and a failed scan of the scripts never excuse a
 *   change; an answer that is still to come holds the merge back.
 * - A renamed file is judged at both paths.
 * - Rules and CI definitions come from the operator and the base branch, so
 *   a pull request changes neither.
 */
export function riskyHits(section: SecuritySection, facts: GateRuleFacts): RiskyChangeHit[] {
  const { files } = facts;
  const rules = securitySettingsFromConfig(section).riskRules;
  return rules.flatMap((rule): RiskyChangeHit[] => {
    if (rule.action !== "require-human-approval") return [];
    const requires = "human-approval" as const;
    const hit = { rule: rule.id, description: rule.id, requires };
    if (!files.ok) {
      if (files.why !== "rate-limited") return [{ ...hit, assumed: true }];
      const awaits = {
        reason: "rate-limited",
        message: "Could not read the changed files for the current commit.",
        ...(files.retryAt === undefined ? {} : { retryAt: files.retryAt }),
      };
      return [{ ...hit, assumed: true, awaits }];
    }
    const direct = evaluateRiskyChanges(files.value, [rule]).flatMap(({ paths }) => paths);
    const scripts = scriptsFor(rule, facts);
    const called = scripts.kind === "touched" ? scripts.paths : [];
    const paths = [...new Set([...direct, ...called])];
    if (direct.length > 0 || scripts.kind === "touched") return [{ ...hit, assumed: false, paths }];
    if (scripts.kind === "untouched") return [];
    return [
      { ...hit, assumed: true, ...(scripts.kind === "awaited" ? { awaits: scripts.awaits } : {}) },
    ];
  });
}

const APPROVE = {
  actions: [
    "Somebody other than the author who may approve merges (a maintainer by default) checks the change and approves this commit on the code host.",
    "Then ask for a retry.",
  ],
};

/** What a person can do when nobody approved a risky change in time. */
export const RISKY_WORDING: LoadedPolicy = {
  name: "risky-changes",
  source: "built-in",
  definition: {
    name: "risky-changes",
    noticeTemplates: {
      "risky-change-unapproved-expired": APPROVE,
      [`${SCRIPTS_PENDING}-expired`]: APPROVE,
    },
  },
};

/** The same for a build that nobody approved in time. */
export const PROOF_WORDING: LoadedPolicy = {
  name: "build-proof",
  source: "built-in",
  definition: { name: "build-proof", noticeTemplates: { "build-unproven-expired": APPROVE } },
};
