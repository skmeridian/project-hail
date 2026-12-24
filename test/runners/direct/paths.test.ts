import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { isInside, isVcsSegment, resolveWorkspacePath } from "../../../src/runners/direct/paths.js";
import { ToolError } from "../../../src/runners/direct/toolHost.js";

const ROOT = path.resolve("workspace-root");

function refusal(requested: unknown): string {
  try {
    resolveWorkspacePath(ROOT, requested);
  } catch (error) {
    assert.ok(error instanceof ToolError);
    return error.code;
  }
  return "accepted";
}

describe("resolveWorkspacePath", () => {
  it("resolves ordinary relative paths below the root, with either separator", () => {
    assert.deepEqual(resolveWorkspacePath(ROOT, "src/a.ts"), {
      absolute: path.join(ROOT, "src", "a.ts"),
      segments: ["src", "a.ts"],
      relative: "src/a.ts",
    });
    assert.equal(resolveWorkspacePath(ROOT, "src\\lib\\b.ts").relative, "src/lib/b.ts");
    assert.equal(resolveWorkspacePath(ROOT, "./src//a.ts").relative, "src/a.ts");
    assert.equal(resolveWorkspacePath(ROOT, "src/../docs/x.md").relative, "docs/x.md");
    assert.equal(resolveWorkspacePath(ROOT, ".").relative, ".");
    assert.equal(resolveWorkspacePath(ROOT, ".").absolute, ROOT);
    assert.equal(
      resolveWorkspacePath(ROOT, ".github/workflows/ci.yml").relative,
      ".github/workflows/ci.yml",
    );
    assert.equal(resolveWorkspacePath(ROOT, ".gitignore").relative, ".gitignore");
  });

  const escapes: [string, unknown, string][] = [
    ["parent", "..", "outside-workspace"],
    ["parent file", "../secrets.txt", "outside-workspace"],
    ["climb after descent", "src/../../etc/passwd", "outside-workspace"],
    ["backslash climb", "..\\..\\windows\\system32", "outside-workspace"],
    ["mixed climb", "src\\..\\../x", "outside-workspace"],
    ["absolute posix", "/etc/passwd", "outside-workspace"],
    ["absolute drive", "C:\\Users\\alice\\notes.txt", "outside-workspace"],
    ["absolute drive, forward slashes", "c:/Users/alice", "outside-workspace"],
    ["drive-relative", "C:notes.txt", "outside-workspace"],
    ["UNC share", "\\\\server\\share\\x", "outside-workspace"],
    ["alternate data stream", "src/a.ts:hidden", "outside-workspace"],
    ["vcs directory", ".git/config", "forbidden-path"],
    ["vcs directory itself", ".git", "forbidden-path"],
    ["vcs hooks, nested", "vendor/lib/.git/hooks/pre-commit", "forbidden-path"],
    ["vcs directory, other case", ".GIT/config", "forbidden-path"],
    ["vcs directory, trailing dot", ".git./config", "forbidden-path"],
    ["vcs directory, trailing space", ".git /config", "forbidden-path"],
    ["vcs directory, short name", "GIT~1/config", "forbidden-path"],
    ["vcs directory via backslash", "src\\..\\.git\\config", "forbidden-path"],
    ["NUL", "src/a.ts\0.png", "invalid-input"],
    ["empty", "", "invalid-input"],
    ["blank", "   ", "invalid-input"],
    ["not a string", 42, "invalid-input"],
    ["missing", undefined, "invalid-input"],
  ];
  for (const [name, requested, code] of escapes) {
    it(`refuses ${name} as ${code}`, () => {
      assert.equal(refusal(requested), code);
    });
  }
});

describe("isVcsSegment", () => {
  it("matches only version-control metadata", () => {
    for (const name of [".git", ".Git", ".git.", ".git  ", "git~1"])
      assert.ok(isVcsSegment(name), name);
    for (const name of [".github", ".gitignore", "git", ".gitmodules", "x.git"]) {
      assert.ok(!isVcsSegment(name), name);
    }
  });
});

describe("isInside", () => {
  it("accepts the root and what lies below it, and nothing else", () => {
    assert.ok(isInside("/work/repo", "/work/repo", "linux"));
    assert.ok(isInside("/work/repo", "/work/repo/src/a.ts", "linux"));
    assert.ok(!isInside("/work/repo", "/work/repo-other/a.ts", "linux"));
    assert.ok(!isInside("/work/repo", "/work", "linux"));
    assert.ok(!isInside("/work/repo", "/etc/passwd", "linux"));
    assert.ok(!isInside("/work/repo", "/work/Repo/a.ts", "linux"));
  });

  it("ignores letter case and refuses another drive on Windows", () => {
    assert.ok(isInside("C:\\work\\repo", "c:\\Work\\Repo\\src\\a.ts", "win32"));
    assert.ok(!isInside("C:\\work\\repo", "D:\\work\\repo\\a.ts", "win32"));
    assert.ok(!isInside("C:\\work\\repo", "C:\\work\\repo2", "win32"));
  });
});
