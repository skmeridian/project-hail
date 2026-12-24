import { z } from "zod";

import type { Vulnerability, VulnScanOutcome, VulnSeverity } from "./types.js";
import { SEVERITY_ORDER } from "./types.js";

/** What the vulnerability gate enforces. */
export interface VulnPolicy {
  /** True: a source that errors, times out or is missing blocks the gate (fail closed). */
  readonly required: boolean;
  /** Vulnerabilities at or above this severity block. */
  readonly blockSeverity: Exclude<VulnSeverity, "unknown">;
  /** False (default): vulnerabilities already on the base are reported, not blocking. */
  readonly blockPreexisting: boolean;
  /** True (default): a vulnerability whose severity the source did not state is treated as blocking. */
  readonly blockUnknownSeverity: boolean;
}

/** Schema of the policy in configuration. Unknown keys are rejected. */
export const vulnPolicySchema = z
  .strictObject({
    required: z.boolean().default(true),
    block_severity: z.enum(["low", "moderate", "high", "critical"]).default("high"),
    block_preexisting: z.boolean().default(false),
    block_unknown_severity: z.boolean().default(true),
  })
  .transform((raw): VulnPolicy => ({
    required: raw.required,
    blockSeverity: raw.block_severity,
    blockPreexisting: raw.block_preexisting,
    blockUnknownSeverity: raw.block_unknown_severity,
  }));

/** The policy used when configuration says nothing. */
export const DEFAULT_VULN_POLICY: VulnPolicy = vulnPolicySchema.parse({});

/** What one source reported for a pull request. */
export interface SourceReport {
  readonly source: string;
  readonly reports: "inventory" | "introduced";
  readonly head: VulnScanOutcome;
  /** The base scan; expected for `inventory` sources, absent for `introduced` ones. */
  readonly base?: VulnScanOutcome;
}

/** A source that did not deliver a usable answer. */
export interface SourceFailure {
  readonly source: string;
  readonly side: "base" | "head";
  readonly reason: "error" | "timeout" | "unparseable" | "missing";
}

/**
 * The policy decision.
 * - `pass`: nothing blocks.
 * - `blocked`: at least one vulnerability blocks.
 * - `unavailable`: nothing is known to block, but a required source gave no usable answer.
 */
export interface VulnEvaluation {
  readonly status: "pass" | "blocked" | "unavailable";
  readonly introduced: readonly Vulnerability[];
  readonly preexisting: readonly Vulnerability[];
  /** The subset of the two lists above that blocks under the policy. */
  readonly blocking: readonly Vulnerability[];
  readonly failures: readonly SourceFailure[];
}

function keys(vuln: Vulnerability): string[] {
  return [vuln.id, ...vuln.aliases].map((id) => JSON.stringify([vuln.package, id]));
}

/** True when `severity` is at or above `threshold`; `unknown` follows the policy flag. */
export function severityBlocks(severity: VulnSeverity, policy: VulnPolicy): boolean {
  if (severity === "unknown") return policy.blockUnknownSeverity;
  return SEVERITY_ORDER.indexOf(severity) >= SEVERITY_ORDER.indexOf(policy.blockSeverity);
}

/**
 * Decides whether a pull request's vulnerabilities are within policy. Pure.
 *
 * A vulnerability is INTRODUCED when the head has it and the base does not
 * (same package, same advisory id or alias). When the base scan is not
 * usable, everything on the head counts as introduced: not knowing the base
 * never makes a vulnerability pre-existing. A failed scan is never read as
 * "no vulnerabilities"; with `required`, it makes the result `unavailable`,
 * which the gate treats as blocked.
 *
 * `configuredSources` lists the id of every source the configuration names.
 * One without a report counts as failed, so a source that was silently
 * skipped cannot pass. With no source configured there is nothing to check
 * and the result is `pass`.
 */
export function evaluateVulnPolicy(
  reports: readonly SourceReport[],
  policy: VulnPolicy,
  configuredSources: readonly string[],
): VulnEvaluation {
  const introduced: Vulnerability[] = [];
  const preexisting: Vulnerability[] = [];
  const failures: SourceFailure[] = [];
  const reported = new Set(reports.map((report) => report.source));
  for (const source of configuredSources) {
    if (!reported.has(source)) failures.push({ source, side: "head", reason: "missing" });
  }

  for (const report of reports) {
    if (!report.head.ok) {
      failures.push({ source: report.source, side: "head", reason: report.head.reason });
      continue;
    }
    if (report.reports === "introduced") {
      introduced.push(...report.head.vulnerabilities);
      continue;
    }
    const onBase = new Set<string>();
    if (report.base?.ok === true) {
      for (const vuln of report.base.vulnerabilities) for (const key of keys(vuln)) onBase.add(key);
    } else {
      failures.push({
        source: report.source,
        side: "base",
        reason: report.base === undefined ? "missing" : report.base.reason,
      });
    }
    for (const vuln of report.head.vulnerabilities) {
      (keys(vuln).some((key) => onBase.has(key)) ? preexisting : introduced).push(vuln);
    }
  }

  const blocking = [
    ...introduced.filter((vuln) => severityBlocks(vuln.severity, policy)),
    ...(policy.blockPreexisting
      ? preexisting.filter((vuln) => severityBlocks(vuln.severity, policy))
      : []),
  ];
  const status =
    blocking.length > 0
      ? "blocked"
      : failures.length > 0 && policy.required
        ? "unavailable"
        : "pass";
  return { status, introduced, preexisting, blocking, failures };
}
