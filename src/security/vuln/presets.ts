import type { AuditCommandSpec } from "./commandSource.js";

/**
 * Ready-made audit commands. Each mapping was checked against the tool's
 * output shape; `docs/security-gate.md` records what was checked, against
 * which version, and what was not. A tool that changes its output makes the
 * mapping fail closed rather than report a clean result.
 */
export const AUDIT_PRESETS: Readonly<Record<string, AuditCommandSpec>> = {
  "pnpm-audit": {
    id: "pnpm-audit",
    command: ["pnpm", "audit", "--json"],
    timeoutMs: 120_000,
    reportExitCodes: [0, 1],
    mapping: {
      items: "advisories.*",
      fields: {
        id: ["github_advisory_id", "url", "id"],
        package: ["module_name"],
        severity: ["severity"],
        version: ["findings.0.version"],
        fixedIn: ["patched_versions"],
        url: ["url"],
        aliases: ["cves"],
      },
    },
  },
  "npm-audit": {
    id: "npm-audit",
    command: ["npm", "audit", "--json"],
    timeoutMs: 120_000,
    reportExitCodes: [0, 1],
    mapping: {
      // `via` mixes advisory objects with package names (strings) for
      // transitive paths; only the objects are items.
      items: "vulnerabilities.*.via.*",
      fields: {
        id: ["url", "source"],
        package: ["name"],
        severity: ["severity"],
        url: ["url"],
      },
    },
  },
  "osv-scanner": {
    id: "osv-scanner",
    command: ["osv-scanner", "scan", "--format", "json", "-r", "."],
    timeoutMs: 300_000,
    reportExitCodes: [0, 1],
    mapping: {
      items: "results.*.packages.*.groups.*",
      fields: {
        id: ["ids.0"],
        package: ["^.package.name"],
        // A CVSS base score as a string; empty when the advisory has none.
        severity: ["max_severity"],
        version: ["^.package.version"],
        aliases: ["aliases"],
      },
    },
  },
};
