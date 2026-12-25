import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createCommandVulnSource } from "../../src/security/vuln/commandSource.js";
import { mapAuditOutput, normaliseSeverity } from "../../src/security/vuln/mapping.js";
import type { SourceReport } from "../../src/security/vuln/policy.js";
import {
  DEFAULT_VULN_POLICY,
  evaluateVulnPolicy as evaluate,
} from "../../src/security/vuln/policy.js";
import { AUDIT_PRESETS } from "../../src/security/vuln/presets.js";
import type { Vulnerability, VulnSeverity } from "../../src/security/vuln/types.js";
import { FakeAuditCommandRunner } from "../fakes/auditCommandRunner.js";
import { NPM_AUDIT, OSV_SCANNER, PNPM_AUDIT } from "./auditOutputs.js";

function preset(name: string) {
  const spec = AUDIT_PRESETS[name];
  assert.ok(spec !== undefined, name);
  return spec;
}

describe("bundled output mappings", () => {
  it("maps pnpm audit advisories", () => {
    assert.deepEqual(mapAuditOutput(PNPM_AUDIT, preset("pnpm-audit").mapping, "pnpm-audit"), [
      {
        id: "GHSA-aaaa-bbbb-0001",
        package: "widget-lib",
        severity: "high",
        aliases: ["CVE-0000-00001"],
        source: "pnpm-audit",
        version: "1.2.0",
        fixedIn: ">=1.2.5",
        url: "https://advisories.example.org/GHSA-aaaa-bbbb-0001",
      },
      {
        id: "GHSA-aaaa-bbbb-0002",
        package: "gear-utils",
        severity: "low",
        aliases: [],
        source: "pnpm-audit",
        version: "0.3.1",
        url: "https://advisories.example.org/GHSA-aaaa-bbbb-0002",
      },
    ]);
  });

  it("maps npm audit advisory objects and skips transitive name-only entries", () => {
    const vulns = mapAuditOutput(NPM_AUDIT, preset("npm-audit").mapping, "npm-audit");
    assert.deepEqual(
      vulns.map((vuln) => [vuln.id, vuln.package, vuln.severity]),
      [["https://advisories.example.org/GHSA-aaaa-bbbb-0001", "widget-lib", "critical"]],
    );
  });

  it("maps osv-scanner groups, reading the package from the parent and CVSS scores as severity", () => {
    const vulns = mapAuditOutput(OSV_SCANNER, preset("osv-scanner").mapping, "osv-scanner");
    assert.deepEqual(
      vulns.map((vuln) => [vuln.id, vuln.package, vuln.version, vuln.severity, vuln.aliases]),
      [
        ["GHSA-aaaa-bbbb-0001", "widget-lib", "1.2.0", "critical", ["CVE-0000-00001"]],
        ["GHSA-aaaa-bbbb-0002", "gear-utils", "0.3.1", "unknown", []],
      ],
    );
  });

  it("reads an empty report as no vulnerabilities", () => {
    assert.deepEqual(mapAuditOutput('{"advisories":{}}', preset("pnpm-audit").mapping, "s"), []);
    assert.deepEqual(
      mapAuditOutput('{"vulnerabilities":{}}', preset("npm-audit").mapping, "s"),
      [],
    );
    assert.deepEqual(mapAuditOutput('{"results":[]}', preset("osv-scanner").mapping, "s"), []);
  });

  it("reports the package as unknown when the mapping names no package field", () => {
    const mapping = {
      items: "findings.*",
      fields: { id: ["id"], severity: ["level"], package: [] },
    };
    const output = JSON.stringify({ findings: [{ id: "ADV-1", level: "high" }] });
    assert.deepEqual(mapAuditOutput(output, mapping, "s"), [
      { id: "ADV-1", package: "unknown", severity: "high", aliases: [], source: "s" },
    ]);
  });

  it("does not read a missing list as an empty one", () => {
    for (const value of ["null", '"none"', "0"]) {
      const output = `{"results":${value}}`;
      assert.throws(() => mapAuditOutput(output, preset("osv-scanner").mapping, "s"), /no list/u);
    }
  });

  it("fails closed on output that does not fit, without quoting it", () => {
    const mapping = preset("pnpm-audit").mapping;
    const marker = "MARKER-do-not-echo";
    const bad = [
      `not json ${marker}`,
      JSON.stringify({ error: { code: "ERR", message: marker } }),
      JSON.stringify({ advisories: { "1": { severity: "high", note: marker } } }),
    ];
    for (const output of bad) {
      assert.throws(
        () => mapAuditOutput(output, mapping, "s"),
        (error: unknown) => error instanceof Error && !error.message.includes(marker),
      );
    }
  });
});

describe("normaliseSeverity", () => {
  it("maps words and CVSS scores, and never guesses", () => {
    const cases: [unknown, VulnSeverity][] = [
      ["HIGH", "high"],
      ["Medium", "moderate"],
      ["info", "low"],
      ["9.8", "critical"],
      [7, "high"],
      [4.0, "moderate"],
      [0.1, "low"],
      [0, "unknown"],
      ["", "unknown"],
      ["severe", "unknown"],
      [11, "unknown"],
      [undefined, "unknown"],
    ];
    for (const [raw, expected] of cases)
      assert.equal(normaliseSeverity(raw), expected, String(raw));
    assert.equal(normaliseSeverity("severe", { severe: "critical" }), "critical");
  });
});

describe("createCommandVulnSource", () => {
  const target = { workspaceDir: "/work/widgets", commit: "abc123" };

  it("runs the argument array in the workspace and maps the report", async () => {
    const runner = new FakeAuditCommandRunner({ exitCode: 1, stdout: PNPM_AUDIT, timedOut: false });
    const outcome = await createCommandVulnSource(preset("pnpm-audit"), runner).scan(target);
    assert.ok(outcome.ok);
    assert.equal(outcome.vulnerabilities.length, 2);
    assert.deepEqual(runner.calls, [
      { argv: ["pnpm", "audit", "--json"], cwd: "/work/widgets", timeoutMs: 120_000 },
    ]);
  });

  it("turns every failure into ok:false, never into a clean result", async () => {
    const cases: [ConstructorParameters<typeof FakeAuditCommandRunner>[0], string][] = [
      [new Error("spawn failed"), "error"],
      [{ exitCode: null, stdout: "", timedOut: true }, "timeout"],
      [{ exitCode: null, stdout: "", timedOut: false }, "error"],
      [{ exitCode: 127, stdout: '{"advisories":{}}', timedOut: false }, "error"],
      [{ exitCode: 0, stdout: "", timedOut: false }, "unparseable"],
      [{ exitCode: 1, stdout: '{"error":{"code":"ERR"}}', timedOut: false }, "unparseable"],
    ];
    for (const [script, reason] of cases) {
      const source = createCommandVulnSource(
        preset("pnpm-audit"),
        new FakeAuditCommandRunner(script),
      );
      const outcome = await source.scan(target);
      assert.ok(!outcome.ok);
      assert.equal(outcome.reason, reason);
    }
  });
});

describe("evaluateVulnPolicy", () => {
  const vuln = (id: string, severity: VulnSeverity, aliases: string[] = []): Vulnerability => ({
    id,
    aliases,
    package: "widget-lib",
    severity,
    source: "s",
  });
  const ok = (...vulnerabilities: Vulnerability[]) => ({ ok: true as const, vulnerabilities });
  const failed = { ok: false as const, reason: "timeout" as const, detail: "timed out" };
  const inventory = (head: SourceReport["head"], base?: SourceReport["base"]): SourceReport => ({
    source: "s",
    reports: "inventory",
    head,
    ...(base === undefined ? {} : { base }),
  });

  const evaluateVulnPolicy = (reports: readonly SourceReport[], policy = DEFAULT_VULN_POLICY) =>
    evaluate(reports, policy, ["s"]);

  it("blocks an introduced vulnerability at the threshold and only reports a pre-existing one", () => {
    const result = evaluateVulnPolicy(
      [inventory(ok(vuln("A", "critical"), vuln("B", "high")), ok(vuln("A", "critical")))],
      DEFAULT_VULN_POLICY,
    );
    assert.equal(result.status, "blocked");
    assert.deepEqual(
      result.introduced.map((v) => v.id),
      ["B"],
    );
    assert.deepEqual(
      result.preexisting.map((v) => v.id),
      ["A"],
    );
    assert.deepEqual(
      result.blocking.map((v) => v.id),
      ["B"],
    );
  });

  it("passes when only pre-existing or below-threshold vulnerabilities remain", () => {
    const result = evaluateVulnPolicy(
      [inventory(ok(vuln("A", "critical"), vuln("C", "moderate")), ok(vuln("A", "critical")))],
      DEFAULT_VULN_POLICY,
    );
    assert.equal(result.status, "pass");
    assert.deepEqual(
      result.introduced.map((v) => v.id),
      ["C"],
    );
  });

  it("matches base and head through aliases", () => {
    const result = evaluateVulnPolicy(
      [inventory(ok(vuln("GHSA-1", "high", ["CVE-1"])), ok(vuln("CVE-1", "high")))],
      DEFAULT_VULN_POLICY,
    );
    assert.equal(result.status, "pass");
    assert.equal(result.preexisting.length, 1);
  });

  it("can be told to block pre-existing ones, and blocks unknown severity by default", () => {
    const reports = [inventory(ok(vuln("A", "high")), ok(vuln("A", "high")))];
    assert.equal(
      evaluateVulnPolicy(reports, { ...DEFAULT_VULN_POLICY, blockPreexisting: true }).status,
      "blocked",
    );
    const unknown = [inventory(ok(vuln("U", "unknown")), ok())];
    assert.equal(evaluateVulnPolicy(unknown, DEFAULT_VULN_POLICY).status, "blocked");
    assert.equal(
      evaluateVulnPolicy(unknown, { ...DEFAULT_VULN_POLICY, blockUnknownSeverity: false }).status,
      "pass",
    );
  });

  it("fails closed when a required source fails or a configured source has no report", () => {
    assert.equal(
      evaluateVulnPolicy([inventory(failed, ok())], DEFAULT_VULN_POLICY).status,
      "unavailable",
    );
    const missing = evaluateVulnPolicy([], DEFAULT_VULN_POLICY);
    assert.equal(missing.status, "unavailable");
    assert.deepEqual(missing.failures, [{ source: "s", side: "head", reason: "missing" }]);
    assert.equal(evaluate([], DEFAULT_VULN_POLICY, []).status, "pass");
    const optional = { ...DEFAULT_VULN_POLICY, required: false };
    const result = evaluateVulnPolicy([inventory(failed, ok())], optional);
    assert.equal(result.status, "pass");
    assert.deepEqual(result.failures, [{ source: "s", side: "head", reason: "timeout" }]);
  });

  it("treats everything on the head as introduced when the base scan is unusable", () => {
    for (const base of [failed, undefined]) {
      const result = evaluateVulnPolicy([inventory(ok(vuln("A", "high")), base)], {
        ...DEFAULT_VULN_POLICY,
        required: false,
      });
      assert.equal(result.status, "blocked");
      assert.deepEqual(
        result.introduced.map((v) => v.id),
        ["A"],
      );
    }
    const clean = evaluateVulnPolicy([inventory(ok(), failed)], DEFAULT_VULN_POLICY);
    assert.equal(clean.status, "unavailable");
  });

  it("takes an introduced-only source at its word", () => {
    const report: SourceReport = {
      source: "review",
      reports: "introduced",
      head: ok(vuln("A", "high")),
    };
    const result = evaluate([report], DEFAULT_VULN_POLICY, ["review"]);
    assert.equal(result.status, "blocked");
    assert.deepEqual(result.failures, []);
  });
});
