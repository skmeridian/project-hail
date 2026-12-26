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
import {
  DEFAULT_RISK_RULES,
  evaluateRiskyChanges,
  scriptsCalledByCi,
} from "../../src/security/riskyChanges.js";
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

  it("excuses a lockfile only by its own manifest: same ecosystem, same directory or below", () => {
    // Before: any manifest anywhere cleared every lockfile.
    assert.deepEqual(ids(["Cargo.lock", "package.json"]), [
      "lockfile-only:finding",
      "dependency-manifest:finding",
    ]);
    assert.deepEqual(ids(["services/api/pnpm-lock.yaml", "tools/lint/package.json"]), [
      "lockfile-only:finding",
      "dependency-manifest:finding",
    ]);
    assert.deepEqual(ids(["packages/a/yarn.lock", "package.json"]), [
      "lockfile-only:finding",
      "dependency-manifest:finding",
    ]);
    const both = evaluateRiskyChanges(
      ["pnpm-lock.yaml", "package.json", "crates/x/Cargo.lock", "go.sum"],
      DEFAULT_RISK_RULES,
    );
    assert.deepEqual(both.find((change) => change.ruleId === "lockfile-only")?.paths, [
      "crates/x/Cargo.lock",
      "go.sum",
    ]);
    // Its own manifest still excuses it, in the same directory or in a workspace member.
    for (const pair of [
      ["Cargo.lock", "Cargo.toml"],
      ["Cargo.lock", "crates/x/Cargo.toml"],
      ["services/api/poetry.lock", "services/api/pyproject.toml"],
      ["go.sum", "go.mod"],
      ["src\\App\\packages.lock.json", "src/App/App.csproj"],
    ]) {
      assert.deepEqual(ids(pair), ["dependency-manifest:finding"], pair.join(" + "));
    }
    // A configured rule without pairs keeps its own manifest list, but still by directory.
    const plain: RiskRule[] = [
      {
        id: "locks",
        kind: "lockfile-only",
        lockfiles: ["deps.lock"],
        manifests: ["deps.toml"],
        action: "finding",
      },
    ];
    assert.equal(evaluateRiskyChanges(["a/deps.lock", "a/deps.toml"], plain).length, 0);
    assert.equal(evaluateRiskyChanges(["a/deps.lock", "b/deps.toml"], plain).length, 1);
  });

  it("judges a renamed file at its old path as well as its new one", () => {
    const renamedAway = [{ path: "docs/old-ci.yml.txt", previousPath: ".github/workflows/ci.yml" }];
    assert.deepEqual(
      evaluateRiskyChanges(renamedAway, DEFAULT_RISK_RULES).map((c) => [c.ruleId, c.paths]),
      [["ci-definition", [".github/workflows/ci.yml"]]],
    );
    const lockMoved = [{ path: "vendor/lock.bak", previousPath: "pnpm-lock.yaml" }, "src/a.ts"];
    assert.deepEqual(
      evaluateRiskyChanges(lockMoved, DEFAULT_RISK_RULES).map((c) => c.ruleId),
      ["lockfile-only"],
    );
    const plain = [{ path: "src/b.ts", previousPath: "src/a.ts" }, { path: "README.md" }];
    assert.deepEqual(evaluateRiskyChanges(plain, DEFAULT_RISK_RULES), []);
  });

  it("covers the scripts the base branch's CI definitions call", () => {
    const workflow = [
      "jobs:",
      "  build:",
      "    steps:",
      "      - run: ./scripts/release.sh --tag v1\r",
      "      - run: python tools/build.py && node .github/scripts/notify.mjs",
      '      - run: bash "ci/check all.sh"; pwsh -File ci\\sign.ps1',
      "      - run: make test",
      "      - run: echo ../outside.sh https://example.invalid/x.sh",
      "      - uses: actions/checkout@v4",
    ].join("\n");
    const called = scriptsCalledByCi([{ path: ".github/workflows/ci.yml", text: workflow }]);
    for (const path of [
      "scripts/release.sh",
      "tools/build.py",
      ".github/scripts/notify.mjs",
      "ci/sign.ps1",
      "Makefile",
    ]) {
      assert.ok(called.includes(path), path);
    }
    assert.ok(!called.includes("../outside.sh"));
    const context = { ciScripts: called };
    // Without the list a changed release script is an ordinary file; with it, it needs a person.
    assert.deepEqual(ids(["scripts/release.sh"]), []);
    for (const path of ["scripts/release.sh", "tools\\build.py", "Makefile"]) {
      assert.deepEqual(
        evaluateRiskyChanges([path], DEFAULT_RISK_RULES, context).map((c) => c.ruleId),
        ["ci-definition"],
        path,
      );
    }
    assert.deepEqual(evaluateRiskyChanges(["src/a.ts"], DEFAULT_RISK_RULES, context), []);
    // A rule that did not ask for it is not widened.
    const narrow: RiskRule[] = [
      { id: "ci", kind: "paths", paths: [".github/workflows/**"], action: "finding" },
    ];
    assert.deepEqual(evaluateRiskyChanges(["scripts/release.sh"], narrow, context), []);
    // A script next to a definition is resolved from the definition's directory too.
    const local = scriptsCalledByCi([
      { path: ".gitlab/ci/build.yml", text: "script: ./deploy.sh" },
    ]);
    assert.deepEqual(local, [".gitlab/ci/deploy.sh", "deploy.sh"]);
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

  it("names a commit, a line and a rule for a hit in a message, whatever files are allowed", () => {
    const commit = "a".repeat(40);
    const text = `commit-object ${commit} 2\ntitle\n${sample.line}\ncommit ${commit}\n`;
    const everyFile = { allow: [{ path: "**", reason: "invented" }], inlinePragma: false };
    const decision = decidePush(scanDiff(text, everyFile));
    assert.ok(!decision.push);
    assert.match(decision.why, /- commit-message-or-header:2 \[private-key\] .*\(commit a{12}\)/u);
    assert.ok(!JSON.stringify(decision).includes(sample.secret));
    const theRule = { allow: [{ rule: sample.ruleId, reason: "invented" }], inlinePragma: false };
    assert.deepEqual(decidePush(scanDiff(text, theRule)), { push: true });
  });

  it("never repeats a file name that is shaped like a secret", () => {
    const token = SAMPLES.find(({ ruleId }) => ruleId === "github-token")?.secret ?? "";
    const named = scanDiff(diffAdding(`keys/${token}`, [sample.line]), EMPTY_ALLOW_LIST);
    assert.ok(!JSON.stringify(decidePush(named)).includes(token));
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
    assert.match(decision.why, /has 25 findings/u);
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

describe("a scan that did not see everything", () => {
  const incomplete = { findings: [], suppressed: 0, incomplete: true } as const;

  it("refuses a push, and refuses the gate", () => {
    const decision = decidePush(incomplete);
    assert.equal(decision.push, false);
    assert.equal(decision.push ? null : decision.reason, "scan-incomplete");
    assert.deepEqual(
      reasons(input({ secretScan: { ok: true, value: { head: HEAD, result: incomplete } } })),
      ["secrets-clean:secret-scan-incomplete:refuse"],
    );
  });
});
