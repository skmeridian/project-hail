import { z } from "zod";

import type { OutputMapping } from "./mapping.js";
import { mapAuditOutput, outputMappingSchema } from "./mapping.js";
import type { VulnScanOutcome, VulnScanTarget, VulnSource } from "./types.js";

/** An audit command the host runs in a checkout, and how to read its output. */
export interface AuditCommandSpec {
  readonly id: string;
  /** Executable and arguments as an array. Never passed through a shell. */
  readonly command: readonly string[];
  readonly timeoutMs: number;
  /** Exit codes that mean "the tool ran and its output is a report" (with or without vulnerabilities). */
  readonly reportExitCodes: readonly number[];
  readonly mapping: OutputMapping;
}

/** Schema of an {@link AuditCommandSpec} in configuration. */
export const auditCommandSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/u),
    command: z.array(z.string().min(1)).min(1),
    timeout_ms: z.number().int().positive().max(600_000).default(120_000),
    report_exit_codes: z.array(z.number().int().min(0).max(255)).min(1).default([0, 1]),
    mapping: outputMappingSchema,
  })
  .transform((raw): AuditCommandSpec => ({
    id: raw.id,
    command: raw.command,
    timeoutMs: raw.timeout_ms,
    reportExitCodes: raw.report_exit_codes,
    mapping: raw.mapping,
  }));

/** What came back from running a command. */
export interface AuditCommandResult {
  /** Null when the process could not be started or was killed. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly timedOut: boolean;
}

/**
 * Runs an audit command on the host. An IO boundary: the real implementation
 * uses the process host (allowlisted environment, no code-host credentials,
 * tree kill on timeout); the fake is `test/fakes/auditCommandRunner.ts`.
 */
export interface AuditCommandRunner {
  run(
    argv: readonly string[],
    options: { readonly cwd: string; readonly timeoutMs: number },
  ): Promise<AuditCommandResult>;
}

/**
 * A {@link VulnSource} backed by an audit command. Every failure (cannot
 * start, timeout, unexpected exit code, output that does not fit the
 * mapping) becomes `ok: false`; none of them is read as a clean result.
 */
export function createCommandVulnSource(
  spec: AuditCommandSpec,
  runner: AuditCommandRunner,
): VulnSource {
  return {
    id: spec.id,
    reports: "inventory",
    async scan(target: VulnScanTarget): Promise<VulnScanOutcome> {
      let result: AuditCommandResult;
      try {
        result = await runner.run(spec.command, {
          cwd: target.workspaceDir,
          timeoutMs: spec.timeoutMs,
        });
      } catch {
        return { ok: false, reason: "error", detail: "the audit command could not be run" };
      }
      if (result.timedOut) {
        return { ok: false, reason: "timeout", detail: "the audit command timed out" };
      }
      if (result.exitCode === null || !spec.reportExitCodes.includes(result.exitCode)) {
        const code = result.exitCode === null ? "none" : String(result.exitCode);
        return { ok: false, reason: "error", detail: `unexpected exit code ${code}` };
      }
      try {
        return { ok: true, vulnerabilities: mapAuditOutput(result.stdout, spec.mapping, spec.id) };
      } catch (error) {
        const detail = error instanceof Error ? error.message : "output did not fit the mapping";
        return { ok: false, reason: "unparseable", detail };
      }
    },
  };
}
