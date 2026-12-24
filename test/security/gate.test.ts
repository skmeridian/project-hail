import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SecurityGateInput } from "../../src/security/gate.js";
import {
  decidePush,
  evaluateSecurityGate,
  riskyChangeFindings,
  safePath,
  SECURITY_PREDICATES,
  secretReviewFindings,
} from "../../src/security/gate.js";
import type { RiskRule } from "../../src/security/riskyChanges.js";
import { DEFAULT_RISK_RULES, evaluateRiskyChanges } from "../../src/security/riskyChanges.js";
import { EMPTY_ALLOW_LIST } from "../../src/security/allowList.js";
import { scanDiff } from "../../src/security/scan.js";
import type { VulnEvaluation } from "../../src/security/vuln/policy.js";
import { diffAdding, SAMPLES } from "./samples.js";

const HEAD = "1111111";
const passEvaluation: VulnEvaluation = {
  status: "pass",
  introduced: [],
  preexisting: [],
  blocking: [],
  failures: [],
};

function input(overrides: Partial<SecurityGateInput> = {}): SecurityGateInput {
  return {
    head: HEAD,
    secretScan: { ok: true, value: { head: HEAD, result: { findings: [], suppressed: 0 } } },
    vulnerabilities: { ok: true, value: { head: HEAD, evaluation: passEvaluation } },
    riskyChanges: { ok: true, value: { head: HEAD, changes: [], humanApprovedHead: false } },
    ...overrides,
  };
}

const reasons = (gate: SecurityGateInput): string[] =>
  evaluateSecurityGate(gate).map(
    (blocker) => `${blocker.predicate}:${blocker.reason}:${blocker.stop}`,
  );

describe("security gate predicates", () => {
  it("passes when every result is clean and for the current head", () => {
    assert.deepEqual(evaluateSecurityGate(input()), []);
  });

  it("declares every predicate fail-closed and rechecked at merge", () => {
    assert.deepEqual(
      SECURITY_PREDICATES.map((predicate) => predicate.id),
      ["secrets-clean", "vulns-within-policy", "risky-changes-approved"],
    );
    for (const predicate of SECURITY_PREDICATES) {
      assert.equal(predicate.onUnreadable, "refuse");
      assert.equal(predicate.recheckAtMerge, true);
    }
  });

  it("refuses on unreadable inputs", () => {
    const unreadable = { ok: false, why: "unreadable" } as const;
    assert.deepEqual(
      reasons(
        input({ secretScan: unreadable, vulnerabilities: unreadable, riskyChanges: unreadable }),
      ),
      [
        "secrets-clean:unreadable:refuse",
        "vulns-within-policy:unreadable:refuse",
        "risky-changes-approved:unreadable:refuse",
      ],
    );
  });

  it("does not accept a result computed for another commit", () => {
    const stale = input({
      secretScan: { ok: true, value: { head: "0000000", result: { findings: [], suppressed: 0 } } },
      vulnerabilities: { ok: true, value: { head: "0000000", evaluation: passEvaluation } },
    });
    assert.deepEqual(reasons(stale), [
      "secrets-clean:stale:wait",
      "vulns-within-policy:stale:wait",
    ]);
  });

  it("blocks on secrets, naming rule ids but neither path nor value", () => {
    const sample = SAMPLES[1];
    assert.ok(sample !== undefined);
    const result = scanDiff(diffAdding("src/evil`name.ts", [sample.line]), EMPTY_ALLOW_LIST);
    const blockers = evaluateSecurityGate(
      input({ secretScan: { ok: true, value: { head: HEAD, result } } }),
    );
    assert.equal(blockers.length, 1);
    assert.equal(blockers[0]?.reason, "secrets-found");
    assert.match(blockers[0]?.message ?? "", /1 possible secret \(github-token\)/u);
    assert.ok(!JSON.stringify(blockers).includes("evil"));
    assert.ok(!JSON.stringify(blockers).includes(sample.secret));
  });

  it("blocks on vulnerabilities over policy and on an unavailable required check", () => {
    const vuln = {
      id: "A",
      aliases: [],
      package: "widget-lib",
      severity: "high",
      source: "s",
    } as const;
    const blocked: VulnEvaluation = {
      ...passEvaluation,
      status: "blocked",
      introduced: [vuln],
      blocking: [vuln],
    };
    const unavailable: VulnEvaluation = {
      ...passEvaluation,
      status: "unavailable",
      failures: [{ source: "s", side: "head", reason: "timeout" }],
    };
    assert.deepEqual(
      reasons(input({ vulnerabilities: { ok: true, value: { head: HEAD, evaluation: blocked } } })),
      ["vulns-within-policy:vulns-over-policy:refuse"],
    );
    assert.deepEqual(
      reasons(
        input({ vulnerabilities: { ok: true, value: { head: HEAD, evaluation: unavailable } } }),
      ),
      ["vulns-within-policy:vuln-check-unavailable:refuse"],
    );
  });

  it("requires a human approval at head for risky changes that demand one", () => {
    const changes = evaluateRiskyChanges(
      [".github/workflows/ci.yml", "src/a.ts"],
      DEFAULT_RISK_RULES,
    );
    const risky = (humanApprovedHead: boolean) =>
      input({ riskyChanges: { ok: true, value: { head: HEAD, changes, humanApprovedHead } } });
    assert.deepEqual(reasons(risky(false)), [
      "risky-changes-approved:risky-change-unapproved:refuse",
    ]);
    assert.deepEqual(reasons(risky(true)), []);
  });
});

describe("evaluateRiskyChanges", () => {
  const ids = (paths: string[]): string[] =>
    evaluateRiskyChanges(paths, DEFAULT_RISK_RULES).map(
      (change) => `${change.ruleId}:${change.action}`,
    );

  it("flags CI definitions on every supported forge", () => {
    for (const path of [
      ".github/workflows/ci.yml",
      ".gitlab-ci.yml",
      "azure-pipelines.yml",
      "bitbucket-pipelines.yml",
      ".gitea/workflows/build.yaml",
      ".github\\workflows\\ci.yml",
    ]) {
      assert.deepEqual(ids([path]), ["ci-definition:require-human-approval"], path);
    }
  });

  it("flags a lockfile change without a manifest change, and a manifest change on its own", () => {
    assert.deepEqual(ids(["pnpm-lock.yaml", "src/a.ts"]), ["lockfile-only:finding"]);
    assert.deepEqual(ids(["pnpm-lock.yaml", "packages/a/package.json"]), [
      "dependency-manifest:finding",
    ]);
    assert.deepEqual(ids(["src/a.ts", "docs/guide.md"]), []);
  });

  it("applies configured path classes with their severity", () => {
    const rules: RiskRule[] = [
      {
        id: "auth-code",
        kind: "paths",
        paths: ["src/auth/**", "**/crypto/**"],
        action: "require-human-approval",
        severity: "BLOCKER",
      },
    ];
    assert.deepEqual(
      evaluateRiskyChanges(["src/auth/session.ts", "lib/crypto/hash.ts", "a.ts"], rules),
      [
        {
          ruleId: "auth-code",
          action: "require-human-approval",
          severity: "BLOCKER",
          paths: ["lib/crypto/hash.ts", "src/auth/session.ts"],
        },
      ],
    );
  });
});

describe("push decision and host findings", () => {
  const sample = SAMPLES[0];
  assert.ok(sample !== undefined);
  const hostile = "src/@alice <!-- hail: x --> `rm`\n.ts";
  const scan = scanDiff(diffAdding("keys/id", [sample.line]), EMPTY_ALLOW_LIST);

  it("allows a clean push", () => {
    assert.deepEqual(decidePush({ findings: [], suppressed: 3 }), { push: true });
  });

  it("refuses a push with findings, listing file, line and rule id and never the value", () => {
    const decision = decidePush(scan);
    assert.ok(!decision.push);
    assert.equal(decision.reason, "secrets-in-commit");
    assert.match(decision.why, /- keys\/id:1 \[private-key\] /u);
    assert.ok(decision.actions.length > 0);
    for (const candidate of SAMPLES) {
      const text = JSON.stringify(
        decidePush(scanDiff(diffAdding("a.txt", [candidate.line]), EMPTY_ALLOW_LIST)),
      );
      assert.ok(!text.includes(candidate.secret), candidate.ruleId);
    }
  });

  it("caps the list and defangs hostile file names", () => {
    const many = {
      findings: Array.from({ length: 25 }, (_unused, i) => ({
        ruleId: "jwt",
        path: hostile,
        line: i + 1,
        origin: "added" as const,
      })),
      suppressed: 0,
    };
    const decision = decidePush(many);
    assert.ok(!decision.push);
    assert.match(decision.why, /25 possible secrets/u);
    assert.match(decision.why, /and 5 more/u);
    assert.ok(!/[@<>`]|\n\.ts/u.test(decision.why.replace(/\n- /gu, " ")));
    assert.equal(safePath(hostile), "src/?alice???--?hail??x?--???rm??.ts");
    assert.equal(safePath("a".repeat(500)).length, 160);
  });

  it("turns secrets into BLOCKER findings and finding-type risky changes into MAJOR ones", () => {
    const findings = secretReviewFindings(scan);
    assert.equal(findings[0]?.severity, "BLOCKER");
    assert.equal(findings[0]?.file, "keys/id");
    assert.equal(findings[0]?.line, 1);
    assert.ok(!JSON.stringify(findings).includes(sample.secret));
    const risky = riskyChangeFindings(
      evaluateRiskyChanges(["pnpm-lock.yaml", ".gitlab-ci.yml"], DEFAULT_RISK_RULES),
    );
    assert.deepEqual(
      risky.map((finding) => [finding.severity, finding.title, finding.file]),
      [["MAJOR", "Risky change (lockfile-only)", "pnpm-lock.yaml"]],
    );
  });
});
