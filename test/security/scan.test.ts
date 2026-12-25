import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AllowList } from "../../src/security/allowList.js";
import { EMPTY_ALLOW_LIST } from "../../src/security/allowList.js";
import { SECRET_RULES } from "../../src/security/rules.js";
import { describeFinding, matchRules, scanDiff, scanFile } from "../../src/security/scan.js";
import { diffAdding, filler, SAMPLES } from "./samples.js";

describe("secret rules", () => {
  it("has a sample for every rule, and every sample trips its rule", () => {
    const covered = new Set(SAMPLES.map((sample) => sample.ruleId));
    for (const rule of SECRET_RULES) assert.ok(covered.has(rule.id), `no sample for ${rule.id}`);
    for (const sample of SAMPLES) {
      assert.ok(matchRules(sample.line).includes(sample.ruleId), `${sample.ruleId} did not match`);
    }
  });

  it("has unique, lowercase rule ids and global patterns", () => {
    const ids = SECRET_RULES.map((rule) => rule.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const rule of SECRET_RULES) {
      assert.match(rule.id, /^[a-z][a-z0-9-]*$/u);
      assert.ok(rule.pattern.global, rule.id);
    }
  });

  it("does not flag placeholders, references or ordinary code", () => {
    const clean = [
      "password: ${DB_PASSWORD}",
      'password = "changeme"',
      "const password = readPassword();",
      "password = dbPassword",
      "DATABASE_URL=postgres://app:${PASSWORD}@localhost/app",
      "url: https://user:<password>@example.com/",
      "see http://localhost:8080/path@v2",
      "api_key: $API_KEY",
      "token: process.env.HAIL_TOKEN",
      "const tokenProvider = createInstallationTokenProvider(options);",
      `integrity: sha512-${filler(60)}`,
      `commit ${filler(40, "0123456789abcdef")}`,
      "Authorization: Bearer <token>",
      "client_secret = aaaaaaaaaaaaaaaaaaaaaaaaaaaa1",
    ];
    for (const line of clean) assert.deepEqual(matchRules(line), [], line);
  });

  it("finds a secret far into a very long line", () => {
    const sample = SAMPLES[1];
    assert.ok(sample !== undefined);
    const line = `${"a ".repeat(20000)}${sample.line}${" b".repeat(9000)}`;
    assert.deepEqual(matchRules(line), [sample.ruleId]);
  });
});

describe("scanDiff", () => {
  it("reports file, line and rule for added lines only", () => {
    const sample = SAMPLES[1];
    assert.ok(sample !== undefined);
    const diff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,2 +10,3 @@ function main() {",
      " const a = 1;",
      `-const old = "${sample.line}";`,
      "+const b = 2;",
      `+const c = "${sample.line}";`,
      "",
    ].join("\n");
    assert.deepEqual(scanDiff(diff, EMPTY_ALLOW_LIST).findings, [
      { ruleId: sample.ruleId, path: "src/app.ts", line: 12, origin: "added" },
    ]);
  });

  it("parses CRLF diffs the same way", () => {
    const sample = SAMPLES[0];
    assert.ok(sample !== undefined);
    const lf = scanDiff(diffAdding("keys/id", ["x", sample.line]), EMPTY_ALLOW_LIST);
    const crlf = scanDiff(diffAdding("keys/id", ["x", sample.line], "\r\n"), EMPTY_ALLOW_LIST);
    assert.deepEqual(crlf, lf);
    assert.equal(lf.findings[0]?.line, 2);
  });

  it("does not read added content that looks like a diff header as a header", () => {
    const sample = SAMPLES[3];
    assert.ok(sample !== undefined);
    const diff = diffAdding("notes.txt", ["++ b/other.txt", "@@ -1 +1 @@", sample.line]);
    assert.deepEqual(scanDiff(diff, EMPTY_ALLOW_LIST).findings, [
      { ruleId: sample.ruleId, path: "notes.txt", line: 3, origin: "added" },
    ]);
  });

  it("reports an environment file once, but not its template", () => {
    const result = scanDiff(
      diffAdding("deploy/.env.production", ["PORT=8080"]) + diffAdding(".env.example", ["PORT="]),
      EMPTY_ALLOW_LIST,
    );
    assert.deepEqual(result.findings, [
      { ruleId: "env-file", path: "deploy/.env.production", line: 1, origin: "added" },
    ]);
  });

  it("ignores deleted files and binary changes", () => {
    const diff = [
      "diff --git a/old.txt b/old.txt",
      "deleted file mode 100644",
      "--- a/old.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone",
      "diff --git a/logo.png b/logo.png",
      "Binary files a/logo.png and b/logo.png differ",
      "",
    ].join("\n");
    assert.deepEqual(scanDiff(diff, EMPTY_ALLOW_LIST), { findings: [], suppressed: 0 });
  });
});

describe("allow-list and pragma", () => {
  const sample = SAMPLES.find((candidate) => candidate.ruleId === "connection-string");
  assert.ok(sample !== undefined);
  const allow = (entries: AllowList["allow"], inlinePragma = false): AllowList => ({
    allow: entries,
    inlinePragma,
  });

  it("suppresses by path and rule together, and counts it", () => {
    const list = allow([{ path: "config/*.yaml", rule: "connection-string", reason: "fixture" }]);
    const hit = scanDiff(diffAdding("config/dev.yaml", [sample.line]), list);
    assert.deepEqual(hit, { findings: [], suppressed: 1 });
    assert.equal(scanDiff(diffAdding("src/dev.yaml", [sample.line]), list).findings.length, 1);
    assert.equal(
      scanDiff(diffAdding("config/dev.yaml", [SAMPLES[0]?.line ?? ""]), list).findings.length,
      1,
    );
  });

  it("never honours a pragma on an added line", () => {
    const line = `${sample.line} # hail:allow-secret connection-string`;
    const result = scanDiff(diffAdding("a.txt", [line]), allow([], true));
    assert.equal(result.findings.length, 1);
    assert.equal(scanFile("a.txt", line, allow([], true), "added").findings.length, 1);
  });

  it("honours a pragma on an existing line only when enabled and only for the named rule", () => {
    const line = `${sample.line} # hail:allow-secret connection-string`;
    assert.equal(scanFile("a.txt", line, allow([], true), "existing").findings.length, 0);
    assert.equal(scanFile("a.txt", line, allow([], false), "existing").findings.length, 1);
    const wrong = `${sample.line} # hail:allow-secret jwt`;
    assert.equal(scanFile("a.txt", wrong, allow([], true), "existing").findings.length, 1);
    const bare = `${sample.line} # hail:allow-secret`;
    assert.equal(scanFile("a.txt", bare, allow([], true), "existing").findings.length, 1);
  });
});

describe("findings never carry the value", () => {
  it("keeps every matched value out of findings and descriptions", () => {
    for (const sample of SAMPLES) {
      const content = `first line\r\n${sample.line}\r\n`;
      const fromFile = scanFile("dir\\file.txt", content, EMPTY_ALLOW_LIST, "existing");
      const fromDiff = scanDiff(diffAdding("dir/file.txt", [sample.line]), EMPTY_ALLOW_LIST);
      for (const result of [fromFile, fromDiff]) {
        assert.ok(result.findings.length > 0, sample.ruleId);
        const text = JSON.stringify(result) + result.findings.map(describeFinding).join("\n");
        assert.ok(!text.includes(sample.secret), `${sample.ruleId} leaked its value`);
        assert.ok(!text.includes(sample.secret.slice(0, 8)), `${sample.ruleId} leaked a prefix`);
        for (const finding of result.findings) {
          assert.deepEqual(Object.keys(finding).sort(), ["line", "origin", "path", "ruleId"]);
          assert.equal(finding.path, "dir/file.txt");
        }
      }
      assert.equal(fromFile.findings[0]?.line, 2);
    }
  });
});
