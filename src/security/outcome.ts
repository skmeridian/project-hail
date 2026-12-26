import { createHash } from "node:crypto";

import { redact } from "../util/redact.js";
import type { SecuritySettings } from "./fromConfig.js";
import { manifestChangesCi, ROOT_MANIFEST } from "./manifestChange.js";
import { normalisePath } from "./pathMatch.js";
import { CI_DEFINITION_PATHS, scriptsCalledByCi } from "./riskyChanges.js";
import { SECRET_RULES } from "./rules.js";
import type { SecretScanResult } from "./scan.js";
import type { VulnEvaluation } from "./vuln/policy.js";
import type { Vulnerability } from "./vuln/types.js";

/**
 * What a scan of a head comes to.
 * - `clean`: the scan saw everything and nothing blocks.
 * - `blocked`: something was found that blocks a merge.
 * - `unreadable`: the scan failed or saw only part. Never a pass.
 * - `not-scanned`: the operator's configuration asks for no scan, or accepts
 *   that this one failed. It does not block, and it is never called clean.
 */
export type ScanOutcome = "clean" | "blocked" | "unreadable" | "not-scanned";

/**
 * One line of what was found, safe to store. Names and numbers. A base-changes
 * finding may also carry the bounded text of lines that were not found.
 * Matched secrets are never among it.
 */
export type FindingRecord = Readonly<Record<string, string | number | boolean | readonly string[]>>;

/** An outcome with what led to it. */
export interface JudgedScan {
  readonly outcome: ScanOutcome;
  readonly findings: readonly FindingRecord[];
}

/** Raise it when a scanner changes in a way its rule table and settings do not show. */
const SCANNER_VERSION = 1;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Identifies the secret scanner and its settings: a result made with another
 * rule table, allow-list or list of forbidden files is not reused.
 */
export function secretScanDigest(settings: Pick<SecuritySettings, "secrets">): string {
  const rules = SECRET_RULES.map(({ id, pattern, groups }) => [
    id,
    pattern.source,
    pattern.flags,
    groups,
  ]);
  return digest([SCANNER_VERSION, rules, settings.secrets]);
}

/** Identifies the vulnerability sources, how they are read, and the policy. */
export function vulnScanDigest(
  settings: Pick<SecuritySettings, "commands" | "forgeSources" | "vulnPolicy">,
): string {
  return digest([SCANNER_VERSION, settings.commands, settings.forgeSources, settings.vulnPolicy]);
}

/** Identifies how the scripts that CI calls are found. */
export function scriptScanDigest(): string {
  return digest([SCANNER_VERSION, "scripts", CI_DEFINITION_PATHS]);
}

/**
 * Judges which changed files the CI definitions of the base branch call.
 * `blocked` means that there is one: it is not refused, a person has to
 * approve it. The root manifest counts only when the change can alter what CI
 * runs ({@link manifestChangesCi}); without its text it always counts.
 */
export function judgeCalledScripts(
  changed: readonly string[],
  definitions: Parameters<typeof scriptsCalledByCi>[0],
  manifest?: { readonly before: string | null; readonly after: string | null },
): JudgedScan {
  const called = new Set(scriptsCalledByCi(definitions));
  if (manifest !== undefined && !manifestChangesCi(manifest.before, manifest.after)) {
    called.delete(ROOT_MANIFEST);
  }
  const findings = changed
    .filter((path) => called.has(normalisePath(path)))
    .sort()
    // A path is text from the pull request, and could itself be shaped like a secret.
    .map((path) => ({ path: redact(path) }));
  return { outcome: findings.length > 0 ? "blocked" : "clean", findings };
}

/** Judges a secret scan. A hit blocks also when the scan was incomplete; without one, incomplete is unreadable. */
export function judgeSecretScan(result: SecretScanResult): JudgedScan {
  const findings = result.findings.map(({ ruleId, path, line, commit }) => ({
    rule: ruleId,
    // A path is text from the pull request, and could itself be shaped like a secret.
    path: redact(path),
    line,
    ...(commit === undefined ? {} : { commit }),
  }));
  if (findings.length > 0) return { outcome: "blocked", findings };
  return { outcome: result.incomplete === true ? "unreadable" : "clean", findings };
}

/**
 * Judges a vulnerability check under the policy it was evaluated with.
 *
 * Invariant: without a usable scan of the base, nothing can be said to be
 * introduced, so such a check never gives a verdict: it is `unreadable`, or
 * `not-scanned` where the operator does not require the check. The same
 * holds for any other failed source, unless another one found something that
 * blocks. No failure ever becomes `clean`.
 */
export function judgeVulnerabilities(evaluation: VulnEvaluation, required: boolean): JudgedScan {
  const failed = required ? "unreadable" : "not-scanned";
  if (evaluation.failures.some((failure) => failure.side === "base")) {
    return { outcome: failed, findings: [] };
  }
  const introduced = new Set(evaluation.introduced);
  const findings = evaluation.blocking.map((vuln: Vulnerability) => ({
    package: redact(vuln.package),
    id: redact(vuln.id),
    severity: vuln.severity,
    introduced: introduced.has(vuln),
  }));
  if (evaluation.status === "blocked") return { outcome: "blocked", findings };
  return { outcome: evaluation.failures.length > 0 ? failed : "clean", findings: [] };
}
