/**
 * Invented audit outputs with the JSON shape of each bundled tool. Package
 * names, advisory ids and URLs are made up; only the structure mirrors the
 * tools (see docs/security-gate.md for what was checked).
 */

/** Shape of `pnpm audit --json`: advisories keyed by numeric id. */
export const PNPM_AUDIT = JSON.stringify({
  actions: [],
  advisories: {
    "9000001": {
      findings: [{ version: "1.2.0", paths: [".>widget-lib"] }],
      id: 9000001,
      title: "Invented advisory one",
      cves: ["CVE-0000-00001"],
      severity: "high",
      module_name: "widget-lib",
      vulnerable_versions: "<1.2.5",
      github_advisory_id: "GHSA-aaaa-bbbb-0001",
      patched_versions: ">=1.2.5",
      url: "https://advisories.example.org/GHSA-aaaa-bbbb-0001",
    },
    "9000002": {
      findings: [{ version: "0.3.1", paths: [".>widget-lib>gear-utils"] }],
      id: 9000002,
      title: "Invented advisory two",
      cves: [],
      severity: "low",
      module_name: "gear-utils",
      vulnerable_versions: "<0.4.0",
      github_advisory_id: "GHSA-aaaa-bbbb-0002",
      patched_versions: null,
      url: "https://advisories.example.org/GHSA-aaaa-bbbb-0002",
    },
  },
  muted: [],
  metadata: { vulnerabilities: { info: 0, low: 1, moderate: 0, high: 1, critical: 0 } },
});

/** Shape of `npm audit --json` (report version 2): packages with a mixed `via` list. */
export const NPM_AUDIT = JSON.stringify({
  auditReportVersion: 2,
  vulnerabilities: {
    "widget-lib": {
      name: "widget-lib",
      severity: "critical",
      isDirect: true,
      via: [
        {
          source: 9000001,
          name: "widget-lib",
          dependency: "widget-lib",
          title: "Invented advisory one",
          url: "https://advisories.example.org/GHSA-aaaa-bbbb-0001",
          severity: "critical",
          range: "<1.2.5",
        },
      ],
      fixAvailable: true,
    },
    "widget-app": {
      name: "widget-app",
      severity: "critical",
      isDirect: false,
      // A transitive entry: `via` names the package it inherits from.
      via: ["widget-lib"],
      fixAvailable: true,
    },
  },
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 2, total: 2 } },
});

/** Shape of `osv-scanner --format json`: results, packages, alias groups. */
export const OSV_SCANNER = JSON.stringify({
  results: [
    {
      source: { path: "/work/widgets/package-lock.json", type: "lockfile" },
      packages: [
        {
          package: { name: "widget-lib", version: "1.2.0", ecosystem: "npm" },
          vulnerabilities: [{ id: "GHSA-aaaa-bbbb-0001", aliases: ["CVE-0000-00001"] }],
          groups: [
            { ids: ["GHSA-aaaa-bbbb-0001"], aliases: ["CVE-0000-00001"], max_severity: "9.8" },
          ],
        },
        {
          package: { name: "gear-utils", version: "0.3.1", ecosystem: "npm" },
          vulnerabilities: [{ id: "GHSA-aaaa-bbbb-0002", aliases: [] }],
          groups: [{ ids: ["GHSA-aaaa-bbbb-0002"], aliases: [], max_severity: "" }],
        },
      ],
    },
  ],
  experimental_config: { licenses: { summary: false, allowlist: [] } },
});
