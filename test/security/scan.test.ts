import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AllowList } from "../../src/security/allowList.js";
import { EMPTY_ALLOW_LIST, parseAllowList } from "../../src/security/allowList.js";
import { decidePush } from "../../src/security/gate.js";
import { SECRET_RULES } from "../../src/security/rules.js";
import {
  describeFinding,
  matchRules,
  mergeScanResults,
  scanDiff,
  scanFile,
} from "../../src/security/scan.js";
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

  it("finds a secret of any length, wherever it lies in a long line", () => {
    const start = ["ey", "J"].join("");
    const gap = " ".repeat(3_000);
    const long: readonly (readonly [string, string])[] = [
      ["jwt", [start + filler(3_000), start + filler(3_000), filler(43)].join(".")],
      ["connection-string", `postgres://app:${filler(3_000)}@db.internal/app`],
      ["assigned-password", `password = "${filler(3_000)}"`],
      ["assigned-password", `password =${gap}"${filler(12)}"`],
      ["assigned-secret", `api_key =${gap}"${filler(40)}"`],
      ["authorization-header", `Authorization:${gap}Bearer ${filler(40)}`],
    ];
    for (const [ruleId, text] of long) {
      for (let before = 4_000; before < 13_000; before += 500) {
        const line = `${". ".repeat(before / 2)}${text} ;`;
        assert.ok(matchRules(line).includes(ruleId), `${ruleId} after ${String(before)}`);
      }
    }
  });

  it("finds an unquoted password at the end of the line only, whatever is before it", () => {
    const value = `local-${filler(8)}`;
    for (const line of [
      `PASSWORD=${value}  `,
      `a=1 password=x_password: ${value}`,
      `password := ${value}`,
      `xpassword password = ${value}`,
    ]) {
      assert.deepEqual(matchRules(line), ["assigned-password"], line);
    }
    for (const line of [`password=${value} and more`, "password:=change-me", "password=short-1"]) {
      assert.deepEqual(matchRules(line), [], line);
    }
  });

  it("takes time in proportion to the length of a line, for every rule", () => {
    const start = ["ey", "J"].join("");
    const units = [
      `-${start}aaaaaaaaa`,
      `.${start}aaaaaaaaa`,
      "password=",
      "password= ",
      "secret=",
    ];
    units.push("sk-", "a://b:", "a://b:cccc", "authorization ", "-----BEGIN ", "a", "a.", " ");
    for (const unit of units) {
      for (const tail of ["", ".", '"', " x"]) {
        const line = unit.repeat(Math.ceil(100_000 / unit.length)) + tail;
        const began = performance.now();
        matchRules(line);
        // Well under a second; a rule that reads the line again from each start takes most of a minute.
        assert.ok(performance.now() - began < 5_000, JSON.stringify([unit, tail]));
      }
    }
  });

  it("scans plain data of millions of characters, and names a line it cannot scan", () => {
    const data = "aB3x".repeat(3_000_000);
    assert.deepEqual(matchRules(data), []);
    const line = ["s", "k-"].join("") + data;
    const { findings } = scanFile("dist/data.txt", `x\n${line}`, EMPTY_ALLOW_LIST, "added");
    assert.deepEqual(findings, [
      { ruleId: "unscanned-line", path: "dist/data.txt", line: 2, origin: "added" },
    ]);
    const generated = { path: "dist/**", rule: "unscanned-line", reason: "Generated." };
    const allowed = parseAllowList({ allow: [generated] });
    assert.deepEqual(scanFile("dist/data.txt", line, allowed, "added").findings, []);
    const push = decidePush(scanDiff(diffAdding("dist/data.txt", [line]), EMPTY_ALLOW_LIST));
    assert.match(push.push ? "" : push.why, /dist\/data\.txt:1 \[unscanned-line\] line too long/u);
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

  it("ignores deleted files, and says that a binary file it could not see is missing", () => {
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
    const deletion = diff.split("\n").slice(0, 6).join("\n");
    assert.deepEqual(scanDiff(deletion, EMPTY_ALLOW_LIST), { findings: [], suppressed: 0 });
    const incomplete = { findings: [], suppressed: 0, incomplete: true };
    assert.deepEqual(scanDiff(diff, EMPTY_ALLOW_LIST), incomplete);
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

describe("a history", () => {
  const first = "a".repeat(40);
  const second = "b".repeat(40);
  const secret = SAMPLES[1]?.line ?? "";

  it("names the commit of each finding, and a line in a file cannot forge one", () => {
    const history = [
      `commit ${first}\n\n${diffAdding("src/a.ts", [`commit ${second}`, secret])}`,
      `commit ${second}\n\n${diffAdding("src/a.ts", ["clean"])}`,
    ].join("\n");
    for (const text of [history, history.replaceAll("\n", "\r\n")]) {
      const { findings, incomplete } = scanDiff(text, EMPTY_ALLOW_LIST);
      assert.deepEqual(findings, [
        { ruleId: "github-token", path: "src/a.ts", line: 2, origin: "added", commit: first },
      ]);
      assert.equal(incomplete, undefined);
      assert.match(findings.map(describeFinding).join(), /\(commit a{12}\)$/u);
    }
  });

  it("is incomplete when it is cut off or git left a file's content out", () => {
    const whole = diffAdding("src/a.ts", ["one", "two", "three"]);
    assert.equal(scanDiff(whole, EMPTY_ALLOW_LIST).incomplete, undefined);
    const cut = whole.split("\n").slice(0, -2).join("\n");
    const binary = "diff --git a/x.bin b/x.bin\nBinary files /dev/null and b/x.bin differ\n";
    const patch = "diff --git a/x.bin b/x.bin\nGIT binary patch\nliteral 3\n";
    const combined = "diff --cc a.ts\n--- a/a.ts\n+++ b/a.ts\n@@@ -1,1 -1,1 +1,1 @@@\n";
    const header = whole.slice(0, whole.indexOf(" @@"));
    for (const text of [cut, header, combined, whole + binary, whole + patch]) {
      assert.equal(scanDiff(text, EMPTY_ALLOW_LIST).incomplete, true);
    }
  });

  it("does not take the words of a binary notice inside a file for the notice", () => {
    const text = diffAdding("notes.md", ["Binary files a and b differ"]);
    assert.equal(scanDiff(text, EMPTY_ALLOW_LIST).incomplete, undefined);
  });

  it("stays incomplete when results are merged", () => {
    const clean = scanDiff("", EMPTY_ALLOW_LIST);
    assert.equal(mergeScanResults([clean, { ...clean, incomplete: true }]).incomplete, true);
    assert.equal(mergeScanResults([clean, clean]).incomplete, undefined);
  });
});
