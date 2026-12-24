import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseSecurityConfig } from "../../src/security/config.js";
import type { SecurityGateInput } from "../../src/security/gate.js";
import {
  decidePush,
  evaluateSecurityGate,
  riskyChangeFindings,
  safePath,
  SECURITY_PREDICATES,
  secretReviewFindings,
} from "../../src/security/gate.js";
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

  it("applies configured path classes", () => {
    const rules = parseSecurityConfig({
      risky_changes: [
        {
          id: "auth-code",
          kind: "paths",
          paths: ["src/auth/**", "**/crypto/**"],
          action: "require-human-approval",
        },
      ],
    }).riskyChanges;
    assert.deepEqual(
      evaluateRiskyChanges(["src/auth/session.ts", "lib/crypto/hash.ts", "a.ts"], rules),
      [
        {
          ruleId: "auth-code",
          action: "require-human-approval",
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

describe("parseSecurityConfig", () => {
  it("applies strict defaults", () => {
    const config = parseSecurityConfig(undefined);
    assert.deepEqual(config.secrets, { allow: [], inlinePragma: false });
    assert.deepEqual(config.vulnerabilities.policy, {
      required: true,
      blockSeverity: "high",
      blockPreexisting: false,
      blockUnknownSeverity: true,
    });
    assert.deepEqual(config.vulnerabilities.commands, []);
    assert.equal(config.riskyChanges, DEFAULT_RISK_RULES);
  });

  it("expands presets and accepts a custom command with a mapping", () => {
    const config = parseSecurityConfig({
      vulnerabilities: {
        policy: { block_severity: "moderate", required: false },
        presets: ["pnpm-audit"],
        commands: [
          {
            id: "custom-audit",
            command: ["widget-audit", "--json"],
            timeout_ms: 30000,
            mapping: {
              items: "findings.*",
              fields: { id: ["id"], package: ["pkg"], severity: ["level"], fixed_in: ["fix"] },
              severity_map: { severe: "critical" },
            },
          },
        ],
      },
    });
    assert.deepEqual(
      config.vulnerabilities.commands.map((command) => command.id),
      ["pnpm-audit", "custom-audit"],
    );
    const custom = config.vulnerabilities.commands[1];
    assert.equal(custom?.timeoutMs, 30000);
    assert.deepEqual(custom?.reportExitCodes, [0, 1]);
    assert.deepEqual(custom?.mapping.fields.fixedIn, ["fix"]);
    assert.equal(config.vulnerabilities.policy.blockSeverity, "moderate");
  });

  it("rejects unknown keys, unknown presets, duplicate ids and shell-string commands", () => {
    const mapping = { items: "a.*", fields: { id: ["id"], package: ["p"], severity: ["s"] } };
    const bad: unknown[] = [
      { secret: {} },
      { secrets: { allow: [{ rule: "nope", reason: "x" }] } },
      { vulnerabilities: { presets: ["no-such-tool"] } },
      { vulnerabilities: { presets: ["constructor"] } },
      { vulnerabilities: { presets: ["pnpm-audit", "pnpm-audit"] } },
      { vulnerabilities: { policy: { block_severity: "unknown" } } },
      { vulnerabilities: { commands: [{ id: "x", command: "npm audit --json", mapping }] } },
      { risky_changes: [{ id: "x", kind: "paths", paths: [], action: "finding" }] },
      { risky_changes: [{ id: "x", kind: "paths", paths: ["a"], action: "ignore" }] },
    ];
    for (const value of bad) {
      assert.throws(
        () => parseSecurityConfig(value),
        /invalid security configuration|invalid secret-scan/u,
      );
    }
  });
});
