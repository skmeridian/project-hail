import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { EMPTY_ALLOW_LIST } from "../../src/security/allowList.js";
import {
  judgeSecretScan,
  judgeVulnerabilities,
  secretScanDigest,
  vulnScanDigest,
} from "../../src/security/outcome.js";
import { scanDiff } from "../../src/security/scan.js";
import type { SourceReport, VulnPolicy } from "../../src/security/vuln/policy.js";
import { DEFAULT_VULN_POLICY, evaluateVulnPolicy } from "../../src/security/vuln/policy.js";
import type { Vulnerability, VulnScanOutcome } from "../../src/security/vuln/types.js";
import { diffAdding, SAMPLES } from "./samples.js";

const vuln = (id: string, severity: Vulnerability["severity"] = "high"): Vulnerability => ({
  id,
  aliases: [],
  package: "left-widget",
  severity,
  source: "audit",
});
const ok = (...vulnerabilities: Vulnerability[]): VulnScanOutcome => ({
  ok: true,
  vulnerabilities,
});
const failed: VulnScanOutcome = { ok: false, reason: "timeout", detail: "timed out" };

const judge = (
  head: VulnScanOutcome,
  base: VulnScanOutcome,
  overrides: Partial<VulnPolicy> = {},
  extra: readonly string[] = [],
) => {
  const policy = { ...DEFAULT_VULN_POLICY, ...overrides };
  const report: SourceReport = { source: "audit", reports: "inventory", head, base };
  return judgeVulnerabilities(
    evaluateVulnPolicy([report], policy, ["audit", ...extra]),
    policy.required,
  );
};

describe("judgeSecretScan", () => {
  it("blocks on every kind of secret and keeps only rule, file, line and commit", () => {
    for (const sample of SAMPLES) {
      const text = `commit ${"c".repeat(40)}\n\n${diffAdding(`src/${sample.secret}.txt`, [sample.line])}`;
      const judged = judgeSecretScan(scanDiff(text, EMPTY_ALLOW_LIST));
      assert.equal(judged.outcome, "blocked");
      assert.deepEqual(Object.keys(judged.findings[0] ?? {}).sort(), [
        "commit",
        "line",
        "path",
        "rule",
      ]);
    }
  });

  it("removes a secret that is part of a file name", () => {
    const token = SAMPLES.find((sample) => sample.ruleId === "github-token");
    assert.ok(token !== undefined);
    const diff = diffAdding(`src/${token.secret}/key.pem`, ["x"]);
    const scan = scanDiff(diff, { ...EMPTY_ALLOW_LIST, forbiddenFiles: ["*.pem"] });
    const judged = judgeSecretScan(scan);
    assert.equal(judged.findings.length, 1);
    assert.ok(!JSON.stringify(judged).includes(token.secret));
  });

  it("is unreadable, never clean, when part was not seen", () => {
    const empty = { findings: [], suppressed: 0 };
    assert.equal(judgeSecretScan(empty).outcome, "clean");
    assert.equal(judgeSecretScan({ ...empty, incomplete: true }).outcome, "unreadable");
  });
});

describe("judgeVulnerabilities", () => {
  it("blocks what the change introduces and lets pass what the base already had", () => {
    assert.deepEqual(judge(ok(vuln("A-1")), ok()), {
      outcome: "blocked",
      findings: [{ package: "left-widget", id: "A-1", severity: "high", introduced: true }],
    });
    assert.deepEqual(judge(ok(vuln("A-1")), ok(vuln("A-1"))), { outcome: "clean", findings: [] });
    const strict = judge(ok(vuln("A-1")), ok(vuln("A-1")), { blockPreexisting: true });
    assert.equal(strict.outcome, "blocked");
    assert.equal(strict.findings[0]?.["introduced"], false);
  });

  it("gives no verdict without the base, whatever the head has", () => {
    assert.equal(judge(ok(vuln("A-1")), failed).outcome, "unreadable");
    assert.equal(judge(ok(), failed).outcome, "unreadable");
    assert.equal(judge(ok(vuln("A-1")), failed, { required: false }).outcome, "not-scanned");
  });

  it("never calls a failed source clean, required or not", () => {
    assert.equal(judge(failed, ok()).outcome, "unreadable");
    assert.equal(judge(failed, ok(), { required: false }).outcome, "not-scanned");
    assert.equal(judge(ok(), ok(), {}, ["missing"]).outcome, "unreadable");
    assert.equal(judge(ok(), ok(), { required: false }, ["missing"]).outcome, "not-scanned");
    assert.equal(judge(ok(vuln("A-1")), ok(), {}, ["missing"]).outcome, "blocked");
  });
});

describe("the digests", () => {
  const secrets = { ...EMPTY_ALLOW_LIST, forbiddenFiles: ["*.pem"] };
  const audit = {
    id: "audit",
    command: ["widget-audit"],
    timeoutMs: 1,
    reportExitCodes: [0],
    mapping: { items: "a", fields: { id: ["id"], package: [], severity: ["s"] } },
  };
  const vulns = { commands: [audit], forgeSources: [], vulnPolicy: DEFAULT_VULN_POLICY };

  it("are stable, and change with every setting that can change a result", () => {
    assert.equal(secretScanDigest({ secrets }), secretScanDigest({ secrets: { ...secrets } }));
    assert.equal(vulnScanDigest(vulns), vulnScanDigest({ ...vulns }));
    const allow = [{ path: "docs/**", reason: "examples" }];
    const digests = [
      secretScanDigest({ secrets }),
      secretScanDigest({ secrets: { ...secrets, allow } }),
      secretScanDigest({ secrets: { ...secrets, forbiddenFiles: [] } }),
      vulnScanDigest(vulns),
      vulnScanDigest({ ...vulns, commands: [] }),
      vulnScanDigest({ ...vulns, commands: [{ ...audit, command: ["other-audit"] }] }),
      vulnScanDigest({ ...vulns, vulnPolicy: { ...DEFAULT_VULN_POLICY, required: false } }),
    ];
    assert.equal(new Set(digests).size, digests.length);
  });
});
