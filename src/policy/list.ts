import { qualifiedId } from "./guard.js";
import type { LoadedPolicy } from "./types.js";

/**
 * Renders the loaded plugins for `hail policy list`: every plugin, where it
 * came from, and every rule with what it does when it applies. An operator
 * can see exactly which rules are in force; nothing a plugin adds is hidden.
 * Lines end with `\n` only.
 */
export function formatPolicyList(policies: readonly LoadedPolicy[]): string {
  if (policies.length === 0) return "No policy plugins are loaded.\n";
  const lines: string[] = [];
  for (const policy of policies) {
    const { definition } = policy;
    lines.push(`${policy.name}  (${policy.source})`);
    const row = (kind: string, id: string, detail: string, description: string): void => {
      lines.push(
        `  ${kind.padEnd(7)} ${qualifiedId(policy.name, id)}  [${detail}]  ${description}`,
      );
    };
    for (const rule of definition.gatePredicates ?? []) {
      const onFail = typeof rule.onFail === "string" ? rule.onFail : `route ${rule.onFail.route}`;
      const recheck = rule.recheckAtMerge === true ? ", recheck at merge" : "";
      row(
        "gate",
        rule.id,
        `on fail: ${onFail}, unreadable: ${rule.onUnreadable}${recheck}`,
        rule.description,
      );
    }
    for (const rule of definition.reviewRules ?? []) {
      row("review", rule.id, "tightens review limits", rule.description);
    }
    for (const rule of definition.riskyChangeRules ?? []) {
      row("risky", rule.id, `requires: ${rule.requires}`, rule.description);
    }
    for (const rule of definition.skipRules ?? []) {
      row("skip", rule.id, `stage: ${rule.stage}`, rule.description);
    }
    for (const reason of Object.keys(definition.noticeTemplates ?? {}).sort()) {
      lines.push(`  notice  ${reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
