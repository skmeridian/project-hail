import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { security as securitySchema } from "../../src/config/schema/security.js";
import type { SecuritySection } from "../../src/security/fromConfig.js";
import { securitySettingsFromConfig } from "../../src/security/fromConfig.js";
import { evaluateRiskyChanges, needsCiScripts } from "../../src/security/riskyChanges.js";
import { scanDiff, scanFile } from "../../src/security/scan.js";
import { diffAdding, filler, SAMPLES } from "./samples.js";

/** Parses with the real configuration schema; the assignment is the compile-time contract check. */
function section(input: unknown): SecuritySection {
  const parsed: SecuritySection = securitySchema.parse(input);
  return parsed;
}

describe("securitySettingsFromConfig", () => {
  it("turns the schema defaults into a strict gate", () => {
    const settings = securitySettingsFromConfig(section({}));
    assert.equal(settings.scanPullRequests, true);
    assert.deepEqual(settings.secrets.allow, []);
    assert.equal(settings.secrets.inlinePragma, true);
    assert.equal(settings.secrets.pragmaTag, "hail:allow-secret");
    assert.deepEqual(settings.vulnPolicy, {
      required: true,
      blockSeverity: "high",
      blockPreexisting: false,
      blockUnknownSeverity: true,
    });
    assert.deepEqual(settings.commands, []);
    assert.deepEqual(settings.sourceIds, []);
    assert.deepEqual(settings.riskRules, []);
  });

  it("reports forbidden files but not their templates, and honours an allowance", () => {
    const settings = securitySettingsFromConfig(section({}));
    const diff =
      diffAdding("certs/server.pem", ["x"]) +
      diffAdding(".env.example", ["PORT="]) +
      diffAdding(".env", ["PORT=1"]);
    assert.deepEqual(
      scanDiff(diff, settings.secrets).findings.map((f) => `${f.path}:${f.ruleId}`),
      ["certs/server.pem:forbidden-file", ".env:env-file"],
    );
    const allowed = securitySettingsFromConfig(
      section({
        secret_scan: {
          allow: [{ path: "certs/*.pem", rule: "forbidden-file", reason: "public test cert" }],
        },
      }),
    );
    assert.deepEqual(scanDiff(diffAdding("certs/server.pem", ["x"]), allowed.secrets).findings, []);
  });

  it("uses the configured pragma word, on existing lines only", () => {
    const sample = SAMPLES.find((candidate) => candidate.ruleId === "connection-string");
    assert.ok(sample !== undefined);
    const settings = securitySettingsFromConfig(
      section({ secret_scan: { inline_pragma: "widgets:ok" } }),
    );
    const line = `${sample.line} # widgets:ok connection-string`;
    assert.equal(scanFile("a.txt", line, settings.secrets, "existing").findings.length, 0);
    assert.equal(scanFile("a.txt", line, settings.secrets, "added").findings.length, 1);
    const other = `${sample.line} # hail:allow-secret connection-string`;
    assert.equal(scanFile("a.txt", other, settings.secrets, "existing").findings.length, 1);
  });

  it("turns the entropy rule off when asked, and nothing else", () => {
    const settings = securitySettingsFromConfig(section({ secret_scan: { entropy: false } }));
    const generic = `client_secret = "${filler(32)}"`;
    assert.deepEqual(scanFile("a.ts", generic, settings.secrets, "added").findings, []);
    const token = SAMPLES.find((candidate) => candidate.ruleId === "gitlab-token");
    assert.ok(token !== undefined);
    assert.equal(scanFile("a.ts", token.line, settings.secrets, "added").findings.length, 1);
  });

  it("builds commands from a bundled format or a mapping, and lists forge sources", () => {
    const settings = securitySettingsFromConfig(
      section({
        vulnerabilities: {
          block_severity: "moderate",
          sources: [
            {
              type: "command",
              name: "deps",
              run: ["pnpm", "audit", "--json"],
              format: "pnpm-audit",
            },
            {
              type: "command",
              name: "custom",
              run: ["widget-audit", "--json"],
              mapping: { items: "findings.*", id: "advisory", severity: "level" },
              timeout: "90s",
            },
            { type: "dependency-review" },
          ],
        },
      }),
    );
    assert.deepEqual(settings.sourceIds, ["deps", "custom", "dependency-review"]);
    assert.deepEqual(settings.forgeSources, ["dependency-review"]);
    assert.equal(settings.vulnPolicy.blockSeverity, "moderate");
    const [deps, custom] = settings.commands;
    assert.equal(deps?.timeoutMs, 300_000);
    assert.equal(deps?.mapping.items, "advisories.*");
    assert.equal(custom?.timeoutMs, 90_000);
    assert.deepEqual(custom?.mapping.fields, {
      id: ["advisory"],
      severity: ["level"],
      package: [],
    });
  });

  it("maps risky-change rules, including the built-in detectors", () => {
    const settings = securitySettingsFromConfig(
      section({
        risky_changes: [
          { id: "ci", paths: [".github/workflows/**"], action: "require-approval" },
          { id: "lock", detect: "lockfile-without-manifest", action: "finding", severity: "MINOR" },
          { id: "deps", detect: "dependency-added", action: "finding" },
        ],
      }),
    );
    const hits = (paths: string[]): string[] =>
      evaluateRiskyChanges(paths, settings.riskRules).map(
        (change) => `${change.ruleId}:${change.action}:${change.severity}`,
      );
    assert.deepEqual(hits([".github/workflows/ci.yml"]), ["ci:require-human-approval:MAJOR"]);
    assert.deepEqual(hits(["pnpm-lock.yaml"]), ["lock:finding:MINOR"]);
    assert.deepEqual(hits(["pnpm-lock.yaml", "package.json"]), ["deps:finding:MAJOR"]);
    // The configured detector pairs a lockfile with its own manifest too.
    assert.deepEqual(hits(["Cargo.lock", "package.json"]), [
      "lock:finding:MINOR",
      "deps:finding:MAJOR",
    ]);
    // A rule over a CI definition location also covers the scripts the definitions call.
    const context = { ciScripts: ["scripts/release.sh"] };
    assert.deepEqual(
      evaluateRiskyChanges(["scripts/release.sh"], settings.riskRules, context).map(
        (change) => change.ruleId,
      ),
      ["ci"],
    );
  });

  it("covers the scripts that CI calls for every way to name a place of CI definitions", () => {
    const covers = (...paths: string[]): boolean => {
      const risky_changes = [{ id: "ci", paths, action: "require-approval" as const }];
      const { riskRules } = securitySettingsFromConfig(section({ risky_changes }));
      return riskRules.some(needsCiScripts);
    };
    for (const place of [".github/**", ".github/workflows/*.yml", ".github/workflows/release.yml"])
      assert.equal(covers("docs/**", place), true, place);
    for (const place of [".gitlab-ci.yml", "azure-pipelines.yml", "**"])
      assert.equal(covers(place), true, place);
    assert.equal(covers("src/auth/**", "ci/**"), false);
  });

  it("rejects what the schema cannot check, naming the setting", () => {
    const bad: [unknown, RegExp][] = [
      [{ secret_scan: { allow: [{ rule: "no-such-rule", reason: "typo" }] } }, /allow\.0\.rule/u],
      [
        { vulnerabilities: { sources: [{ type: "command", name: "x", run: ["x"] }] } },
        /sources\.0: needs a format or a mapping/u,
      ],
      [
        {
          vulnerabilities: {
            sources: [{ type: "command", name: "x", run: ["pip-audit"], format: "pip-audit" }],
          },
        },
        /sources\.0\.format: no bundled mapping/u,
      ],
      [
        {
          vulnerabilities: {
            sources: [
              { type: "command", name: "a", run: ["npm", "audit", "--json"], format: "npm-audit" },
              { type: "command", name: "a", run: ["npm", "audit", "--json"], format: "npm-audit" },
            ],
          },
        },
        /two sources share a name/u,
      ],
    ];
    for (const [input, message] of bad) {
      assert.throws(() => securitySettingsFromConfig(section(input)), message);
    }
  });
});
