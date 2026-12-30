import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApprovalRecord, ChangedFile, CheckRun } from "../../../src/forge/types.js";
import { approvalBy, files, HEAD, rolesOf } from "../fixtures.js";
import { added, findings, pullRequest } from "./support.js";
import { evaluateRule } from "../../../src/policy/rules/index.js";

describe("tests-changed-with-source", () => {
  const check = (changed: ChangedFile[], params: unknown = {}) =>
    findings("tests-changed-with-source", params, { files: changed });

  it("wants a test change when source changed", () => {
    assert.equal(check(files("src/widget.ts", "test/widget.test.ts")).length, 0);
    assert.equal(check(files("docs/widget.md")).length, 0);
    assert.deepEqual(check(files("src/b.ts", "src/a.ts"))[0]?.paths, ["src/a.ts", "src/b.ts"]);
  });

  it("counts a file matching both globs as a test", () => {
    assert.equal(check(files("src/widget.test.ts")).length, 0);
  });

  it("uses the configured globs", () => {
    const params = { source: ["lib/**"], tests: ["spec/**"] };
    assert.equal(check(files("lib/a.rb"), params).length, 1);
    assert.equal(check(files("lib/a.rb", "spec/a_spec.rb"), params).length, 0);
    assert.equal(check(files("src/a.ts"), params).length, 0);
  });
});

describe("changelog-fragment-required", () => {
  const check = (changed: ChangedFile[], params: unknown = {}): number =>
    findings("changelog-fragment-required", params, { files: changed }).length;

  it("wants an added or modified entry", () => {
    assert.equal(check(files("src/a.ts")), 1);
    assert.equal(check(files("src/a.ts", "changelog.d/widget.md")), 0);
    assert.equal(check(files("src/a.ts", "CHANGELOG.md")), 0);
    assert.equal(
      check([...files("src/a.ts"), { path: "changelog.d/old.md", status: "removed" }]),
      1,
    );
    assert.equal(check([]), 0);
  });

  it("exempts a pull request that changes only exempt files", () => {
    const params = { exempt: ["docs/**", "test/**"] };
    assert.equal(check(files("docs/a.md", "test/a.test.ts"), params), 0);
    assert.equal(check(files("docs/a.md", "src/a.ts"), params), 1);
  });
});

describe("forbidden-paths", () => {
  const params = { paths: ["infra/**", "**/*.pem"] };

  it("flags a touched path, including the old side of a rename", () => {
    assert.equal(findings("forbidden-paths", params, { files: files("src/a.ts") }).length, 0);
    const moved: ChangedFile = { path: "src/a.tf", status: "renamed", previousPath: "infra/a.tf" };
    const result = findings("forbidden-paths", params, { files: [moved, ...files("keys/x.pem")] });
    assert.deepEqual(result[0]?.paths, ["infra/a.tf", "keys/x.pem"]);
  });

  it("keeps path text out of the message and bounds the evidence", () => {
    const many = files(...Array.from({ length: 50 }, (_, i) => `infra/${String(i)}.tf`));
    const [finding] = findings("forbidden-paths", params, { files: many });
    assert.equal(finding?.message, "50 changed path(s) match a forbidden pattern.");
    assert.equal(finding?.paths?.length, 20);
  });
});

describe("dependency-added-needs-approval", () => {
  const check = (changed: ChangedFile[], approvers = [approvalBy("bob", HEAD)]): number =>
    findings(
      "dependency-added-needs-approval",
      {},
      {
        pr: pullRequest(),
        approval: { state: "none", approvers },
        approverRoles: rolesOf(["bob", "hail-bot[bot]"]),
        files: changed,
      },
    ).length;

  it("needs a human approval of the head only when a manifest changed", () => {
    assert.equal(check(files("src/a.ts"), []), 0);
    assert.equal(check(files("package.json"), []), 1);
    assert.equal(check(files("services/api/package.json")), 0);
    assert.equal(check(files("go.mod"), [approvalBy("bob", "b".repeat(40))]), 1);
    assert.equal(check(files("Cargo.toml"), [approvalBy("hail-bot[bot]", HEAD)]), 1);
  });
});

describe("lockfile-only-change", () => {
  const check = (...paths: string[]): number =>
    findings("lockfile-only-change", {}, { files: files(...paths) }).length;

  it("flags a lockfile that changed without a manifest", () => {
    assert.equal(check("pnpm-lock.yaml"), 1);
    assert.equal(check("pnpm-lock.yaml", "package.json"), 0);
    assert.equal(check("src/a.ts"), 0);
  });
});

describe("visual-approval", () => {
  const runRule = (
    changed: ChangedFile[],
    approvers: readonly ApprovalRecord[] = [],
    checks: readonly CheckRun[] = [],
    params: unknown = { paths: ["images/**"] },
    approverRoles = rolesOf(["bob", "alice", "hail-bot[bot]", "carol"]),
  ) =>
    evaluateRule("visual-approval", params, {
      bots: { ids: [], logins: ["hail-bot[bot]"] },
      pr: pullRequest(),
      approval: { state: "none", approvers },
      approverRoles,
      files: changed,
      checks,
    });
  const evaluate = (
    changed: ChangedFile[],
    approvers: readonly ApprovalRecord[] = [],
    checks: readonly CheckRun[] = [],
    params: unknown = { paths: ["images/**"] },
  ) =>
    findings("visual-approval", params, {
      pr: pullRequest(),
      approval: { state: "none", approvers },
      approverRoles: rolesOf(["bob", "alice", "hail-bot[bot]", "carol"]),
      files: changed,
      checks,
    });

  it("counts both rename paths and ignores changes outside configured paths", () => {
    assert.equal(evaluate(files("src/a.png")).length, 0);
    assert.equal(
      evaluate([{ path: "src/new.png", previousPath: "images/old.png", status: "renamed" }]).length,
      1,
    );
  });

  it("requires current-head approvals from eligible humans only", () => {
    const old = approvalBy("bob", "b".repeat(40));
    const author = approvalBy("alice", HEAD);
    const bot = approvalBy("hail-bot[bot]", HEAD);
    assert.equal(evaluate(files("images/a.png"), [old]).length, 1);
    assert.equal(evaluate(files("images/a.png"), [author, bot]).length, 1);
    assert.equal(evaluate(files("images/a.png"), [approvalBy("bob", HEAD)]).length, 0);
    const unread = runRule(
      files("images/a.png"),
      [approvalBy("bob", HEAD)],
      [],
      { paths: ["images/**"] },
      [],
    );
    assert.deepEqual(unread.kind === "unreadable" ? unread.missing : [], [
      "the role of an account that approved",
    ]);
  });
});

describe("no-new-skip-markers", () => {
  const check = (changed: ChangedFile[], params: unknown = {}) =>
    findings("no-new-skip-markers", params, { files: changed });

  it("looks only at added lines", () => {
    const patch = "@@ -1,2 +1,2 @@\r\n-it.skip('old')\r\n context // TODO old\r\n+it('new')\r\n";
    assert.equal(check([{ path: "test/a.test.ts", status: "modified", patch }]).length, 0);
    const result = check([
      added("test/b.test.ts", "it.only('x', () => {})", "// TODO later"),
      added("test/a.test.ts", "describe.skip('y')"),
      { path: "test/c.test.ts", status: "modified" },
    ]);
    assert.equal(result[0]?.message, "3 added line(s) match a marker pattern.");
    assert.deepEqual(result[0]?.paths, ["test/a.test.ts", "test/b.test.ts"]);
  });

  it("does not treat a diff header as an added line", () => {
    const patch = "--- a/TODO.md\n+++ b/TODO.md\n@@ -0,0 +1 @@\n+done";
    assert.equal(check([{ path: "TODO.md", status: "modified", patch }]).length, 0);
  });

  it("uses the configured patterns and paths", () => {
    const params = { patterns: ["\\bxit\\("], paths: ["spec/**"] };
    assert.equal(check([added("spec/a.js", "xit('later')")], params).length, 1);
    assert.equal(check([added("src/a.js", "xit('later')")], params).length, 0);
    assert.equal(check([added("spec/a.js", "// TODO")], params).length, 0);
  });

  it("refuses an unsafe pattern instead of running it", () => {
    for (const pattern of ["(a+)+$", "(\\w*)*x", "(a)\\1", "[", "x".repeat(201)]) {
      assert.throws(() => check([added("a.js", "aaaa")], { patterns: [pattern] }), pattern);
    }
  });
});
