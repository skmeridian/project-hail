import { tryParseDuration } from "../util/duration.js";
import type { RiskRule, RiskSeverity } from "./riskyChanges.js";
import {
  CI_DEFINITION_PATHS,
  DEPENDENCY_LOCKFILES,
  DEPENDENCY_MANIFESTS,
  LOCKFILE_MANIFESTS,
} from "./riskyChanges.js";
import { SECRET_RULE_IDS } from "./rules.js";
import type { SecretScanPolicy } from "./scan.js";
import type { AuditCommandSpec } from "./vuln/commandSource.js";
import type { VulnPolicy } from "./vuln/policy.js";
import { AUDIT_PRESETS } from "./vuln/presets.js";

/**
 * The `security` section of a repository's resolved configuration, as the
 * configuration module produces it. Declared structurally here because no
 * module imports configuration: composition code passes the section in.
 * A test checks that the configuration schema's output fits this type.
 */
export interface SecuritySection {
  readonly secret_scan: {
    readonly scan_pull_requests: boolean;
    readonly entropy: boolean;
    readonly forbidden_files: readonly string[];
    readonly allow: readonly {
      readonly path?: string | undefined;
      readonly rule?: string | undefined;
      readonly reason: string;
    }[];
    readonly inline_pragma: string;
  };
  readonly vulnerabilities: {
    readonly sources: readonly SecuritySourceInput[];
    readonly block_severity: "low" | "moderate" | "high" | "critical";
    readonly block_preexisting: boolean;
    readonly required: boolean;
    readonly max_age: string;
  };
  readonly risky_changes: readonly {
    readonly id: string;
    readonly paths?: readonly string[] | undefined;
    readonly detect?: "lockfile-without-manifest" | "dependency-added" | undefined;
    readonly action: "require-approval" | "finding";
    readonly severity: RiskSeverity;
  }[];
}

/** One configured vulnerability source. */
export type SecuritySourceInput =
  | { readonly type: "forge-alerts" }
  | { readonly type: "dependency-review" }
  | {
      readonly type: "command";
      readonly name: string;
      readonly run: readonly string[];
      readonly format?: string | undefined;
      readonly mapping?:
        | {
            readonly items: string;
            readonly id: string;
            readonly severity: string;
            readonly package?: string | undefined;
          }
        | undefined;
      readonly timeout: string;
      readonly config_files?: readonly string[] | undefined;
    };

/** The security gate's settings in the form its functions take. */
export interface SecuritySettings {
  readonly secrets: SecretScanPolicy;
  /** Scan pull request heads as well as the bot's own pushes. Pushes are always scanned. */
  readonly scanPullRequests: boolean;
  readonly vulnPolicy: VulnPolicy;
  /** An older vulnerability result is no proof: the advisories may have changed since. */
  readonly vulnMaxAgeMs: number;
  /** Audit commands to run on the host. */
  readonly commands: readonly AuditCommandSpec[];
  /** Forge-backed sources the configuration asks for; the forge adapter must supply them. */
  readonly forgeSources: readonly ("forge-alerts" | "dependency-review")[];
  /** Id of every configured source, for `evaluateVulnPolicy`. */
  readonly sourceIds: readonly string[];
  /** Globs of files that configure an audit command, besides those Hail knows. Never taken from a pull request. */
  readonly scannerConfigFiles: readonly string[];
  readonly riskRules: readonly RiskRule[];
}

function fail(where: string, problem: string): never {
  throw new Error(`invalid security configuration: ${where}: ${problem}`);
}

/**
 * Turns the configured `security` section into the gate's settings. Pure.
 *
 * The section must come from the base branch or the installation's own
 * configuration, never from the pull request under review. What the schema
 * cannot check is checked here, and each problem is an error rather than a
 * silently weaker gate: an unknown rule id in an allowance, an audit format
 * with no bundled mapping, a command with neither format nor mapping, and
 * duplicate source names.
 *
 * @throws {Error} naming the setting, never its surroundings.
 */
export function securitySettingsFromConfig(section: SecuritySection): SecuritySettings {
  const scan = section.secret_scan;
  const allow = scan.allow.map((entry, index) => {
    if (entry.rule !== undefined && !SECRET_RULE_IDS.includes(entry.rule)) {
      fail(`secret_scan.allow.${String(index)}.rule`, "unknown rule id");
    }
    return {
      reason: entry.reason,
      ...(entry.path === undefined ? {} : { path: entry.path }),
      ...(entry.rule === undefined ? {} : { rule: entry.rule }),
    };
  });
  if (!scan.entropy) {
    allow.push({ rule: "assigned-secret", reason: "secret_scan.entropy is off" });
  }

  const commands: AuditCommandSpec[] = [];
  const forgeSources: ("forge-alerts" | "dependency-review")[] = [];
  section.vulnerabilities.sources.forEach((source, index) => {
    const where = `vulnerabilities.sources.${String(index)}`;
    if (source.type !== "command") {
      forgeSources.push(source.type);
      return;
    }
    const timeoutMs = tryParseDuration(source.timeout);
    if (timeoutMs === null) fail(`${where}.timeout`, "not a duration");
    if (source.mapping !== undefined) {
      const { items, id, severity, package: pkg } = source.mapping;
      commands.push({
        id: source.name,
        command: source.run,
        timeoutMs,
        reportExitCodes: [0, 1],
        mapping: {
          items,
          fields: { id: [id], severity: [severity], package: pkg === undefined ? [] : [pkg] },
        },
      });
      return;
    }
    if (source.format === undefined) fail(where, "needs a format or a mapping");
    const preset = Object.hasOwn(AUDIT_PRESETS, source.format)
      ? AUDIT_PRESETS[source.format]
      : undefined;
    if (preset === undefined) {
      fail(`${where}.format`, "no bundled mapping for this format yet; supply a mapping");
    }
    commands.push({ ...preset, id: source.name, command: source.run, timeoutMs });
  });
  const sourceIds = [...commands.map((command) => command.id), ...forgeSources];
  if (new Set(sourceIds).size !== sourceIds.length) {
    fail("vulnerabilities.sources", "two sources share a name");
  }

  const vulnMaxAgeMs = tryParseDuration(section.vulnerabilities.max_age);
  if (vulnMaxAgeMs === null) fail("vulnerabilities.max_age", "not a duration");

  const riskRules = section.risky_changes.map((rule): RiskRule => {
    const action = rule.action === "finding" ? "finding" : "require-human-approval";
    const base = { id: rule.id, action, severity: rule.severity } as const;
    if (rule.detect === "lockfile-without-manifest") {
      return {
        ...base,
        kind: "lockfile-only",
        lockfiles: DEPENDENCY_LOCKFILES,
        manifests: DEPENDENCY_MANIFESTS,
        pairs: LOCKFILE_MANIFESTS,
      };
    }
    // `dependency-added` is approximated: any change to a dependency manifest trips it.
    const paths = rule.paths ?? DEPENDENCY_MANIFESTS;
    // A rule that watches a CI definition location also watches the scripts those definitions call.
    const ciScripts = paths.some((path) => CI_DEFINITION_PATHS.includes(path));
    return { ...base, kind: "paths", paths, ...(ciScripts ? { ciScripts } : {}) };
  });

  return {
    secrets: {
      allow,
      inlinePragma: true,
      pragmaTag: scan.inline_pragma,
      forbiddenFiles: scan.forbidden_files,
    },
    scanPullRequests: scan.scan_pull_requests,
    vulnPolicy: {
      required: section.vulnerabilities.required,
      blockSeverity: section.vulnerabilities.block_severity,
      blockPreexisting: section.vulnerabilities.block_preexisting,
      blockUnknownSeverity: true,
    },
    vulnMaxAgeMs,
    commands,
    forgeSources,
    sourceIds,
    scannerConfigFiles: section.vulnerabilities.sources.flatMap((source) =>
      source.type === "command" ? (source.config_files ?? []) : [],
    ),
    riskRules,
  };
}
