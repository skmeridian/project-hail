import { z } from "zod";

import type { AllowList } from "./allowList.js";
import { parseAllowList } from "./allowList.js";
import type { RiskRule } from "./riskyChanges.js";
import { DEFAULT_RISK_RULES, riskRulesSchema } from "./riskyChanges.js";
import type { AuditCommandSpec } from "./vuln/commandSource.js";
import { auditCommandSchema } from "./vuln/commandSource.js";
import type { VulnPolicy } from "./vuln/policy.js";
import { DEFAULT_VULN_POLICY, vulnPolicySchema } from "./vuln/policy.js";
import { AUDIT_PRESETS } from "./vuln/presets.js";

/** The resolved `security` section of the configuration. */
export interface SecurityConfig {
  readonly secrets: AllowList;
  readonly vulnerabilities: {
    readonly policy: VulnPolicy;
    /** Audit commands to run on the host, presets already expanded. */
    readonly commands: readonly AuditCommandSpec[];
    /** Use the forge's own vulnerability data where the adapter offers it. */
    readonly forgeAlerts: boolean;
  };
  readonly riskyChanges: readonly RiskRule[];
}

const sectionSchema = z.strictObject({
  secrets: z.unknown().optional(),
  vulnerabilities: z
    .strictObject({
      policy: vulnPolicySchema.optional(),
      presets: z.array(z.string()).default([]),
      commands: z.array(auditCommandSchema).default([]),
      forge_alerts: z.boolean().default(false),
    })
    .optional(),
  risky_changes: riskRulesSchema.optional(),
});

/**
 * Validates the `security` section. It must be read from the BASE branch (or
 * the installation's own configuration): a pull request can never loosen the
 * rules that judge it. Unknown keys, unknown presets and duplicate source ids
 * are errors.
 *
 * @throws {Error} naming the invalid field.
 */
export function parseSecurityConfig(input: unknown): SecurityConfig {
  const parsed = sectionSchema.safeParse(input ?? {});
  if (!parsed.success) {
    const where = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`invalid security configuration: ${where}`);
  }
  const vulnerabilities = parsed.data.vulnerabilities ?? {
    presets: [],
    commands: [],
    forge_alerts: false,
  };
  const commands: AuditCommandSpec[] = [];
  for (const name of vulnerabilities.presets) {
    const preset = Object.hasOwn(AUDIT_PRESETS, name) ? AUDIT_PRESETS[name] : undefined;
    if (preset === undefined) {
      throw new Error("invalid security configuration: vulnerabilities.presets: unknown preset");
    }
    commands.push(preset);
  }
  commands.push(...vulnerabilities.commands);
  if (new Set(commands.map((command) => command.id)).size !== commands.length) {
    throw new Error("invalid security configuration: vulnerabilities: duplicate source id");
  }
  return {
    secrets: parseAllowList(parsed.data.secrets ?? {}),
    vulnerabilities: {
      policy: vulnerabilities.policy ?? DEFAULT_VULN_POLICY,
      commands,
      forgeAlerts: vulnerabilities.forge_alerts,
    },
    riskyChanges: parsed.data.risky_changes ?? DEFAULT_RISK_RULES,
  };
}
