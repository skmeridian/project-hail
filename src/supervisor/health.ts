import { z } from "zod";

import { redact } from "../util/redact.js";

/** The result of one named health check. */
export interface HealthCheckResult {
  /** Stable lowercase name, such as `migrations`, `config` or `self-test`. */
  readonly name: string;
  readonly ok: boolean;
  /** Short, redacted explanation; set for a failed check. */
  readonly detail?: string;
}

/**
 * What a new generation reports about itself while it is being probed. The
 * supervisor promotes a generation only on a report whose every check passed.
 */
export interface HealthReport {
  readonly ok: boolean;
  readonly checks: readonly HealthCheckResult[];
}

/**
 * One check a worker runs before it reports healthy (migrations compatible,
 * configuration valid, a self-test job). Resolving means it passed; throwing
 * means it failed.
 */
export interface HealthCheck {
  readonly name: string;
  run(): Promise<void>;
}

const MAX_DETAIL = 300;

const reportSchema = z.strictObject({
  ok: z.boolean(),
  checks: z.array(
    z.strictObject({ name: z.string(), ok: z.boolean(), detail: z.string().optional() }),
  ),
});

/**
 * True only when the report says ok, lists at least one check and every check
 * passed. An empty or self-contradicting report is not a pass.
 */
export function isHealthy(report: HealthReport): boolean {
  return report.ok && report.checks.length > 0 && report.checks.every((check) => check.ok);
}

/**
 * Reads a stored or received report. Anything that is not a well-formed report
 * becomes a failed one, so a malformed report can never promote a generation.
 */
export function parseHealthReport(value: unknown): HealthReport {
  const parsed = reportSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      checks: [{ name: "report", ok: false, detail: "malformed health report" }],
    };
  }
  const checks = parsed.data.checks.map((check): HealthCheckResult =>
    check.detail === undefined
      ? { name: check.name, ok: check.ok }
      : { name: check.name, ok: check.ok, detail: check.detail },
  );
  return { ok: parsed.data.ok, checks };
}

/** Names of the failed checks, for a log line or a notice. Never includes values. */
export function failedChecks(report: HealthReport): string[] {
  const names = report.checks.filter((check) => !check.ok).map((check) => check.name);
  return names.length > 0 || isHealthy(report) ? names : ["report"];
}

/**
 * Runs every check and builds the report. A check that throws is a failure
 * with a redacted, truncated message; later checks still run so the operator
 * sees everything that is wrong at once. No checks at all is not healthy.
 */
export async function runHealthChecks(checks: readonly HealthCheck[]): Promise<HealthReport> {
  const results: HealthCheckResult[] = [];
  for (const check of checks) {
    try {
      await check.run();
      results.push({ name: check.name, ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : "check failed";
      results.push({ name: check.name, ok: false, detail: redact(message).slice(0, MAX_DETAIL) });
    }
  }
  return { ok: results.length > 0 && results.every((result) => result.ok), checks: results };
}
