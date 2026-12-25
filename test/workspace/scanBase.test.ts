import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { sameScanInput } from "../../src/workspace/scanBase.js";
import type { TempRoot } from "./support/harness.js";
import { commitFiles, makeTempRoot } from "./support/harness.js";

describe("sameScanInput", () => {
  let root: TempRoot;
  let repo: string;
  let start: string;
  let head: string;
  before(async () => {
    root = await makeTempRoot();
    repo = path.join(root.dir, "repo");
    await mkdir(repo);
    await git("init", "--quiet", "--initial-branch=main");
    const files = { ".npmrc": "audit=true\n", "package.json": "{}\n", "deps.lock": "left\n" };
    start = await commitFiles(root.git, repo, files, "start");
    await git("switch", "--quiet", "--create", "topic");
    head = await commitFiles(root.git, repo, { "src/a.ts": "one\n" }, "change");
  });
  after(async () => {
    await root.dispose();
  });

  const git = (...args: string[]) => root.git.run(args, { cwd: repo });
  /** A new tip of the base: the start and one commit with these files. */
  const baseWith = async (files: Record<string, string>): Promise<string> => {
    await git("switch", "--quiet", "--detach", start);
    return commitFiles(root.git, repo, files, "on the base");
  };
  const same = (from: string, to: string, at = head) =>
    sameScanInput(
      root.git,
      { cwd: repo, gitDir: path.join(repo, ".git") },
      { from, to, head: at },
      (file) => file === "audit.widget",
    );

  it("holds when the base moved forward without touching a scanner setting", async () => {
    const to = await baseWith({ "src/b.ts": "two\n", "deps.lock": "right\n" });
    assert.deepEqual(await same(start, to), { secrets: true, vulnerabilities: true });
  });

  it("does not hold for the audit when the base changed what steers it", async () => {
    for (const file of [
      ".npmrc",
      "sub/.NPMRC",
      "audit.widget",
      "package.json",
      "sub/package.json",
    ]) {
      const to = await baseWith({ [file]: '{"pnpm":{}}\n' });
      assert.deepEqual(await same(start, to), { secrets: true, vulnerabilities: false }, file);
    }
  });

  it("does not hold for the audit when the head was branched from another commit", async () => {
    const to = await baseWith({ "src/c.ts": "three\n" });
    const later = await commitFiles(root.git, repo, { "src/a.ts": "one\n" }, "from the new tip");
    assert.deepEqual(await same(start, to, later), { secrets: true, vulnerabilities: false });
  });

  it("never holds for a base that was rewritten or moved back, or that is gone", async () => {
    const one = await baseWith({ "src/d.ts": "four\n" });
    const other = await baseWith({ "src/d.ts": "five\n" });
    const never = { secrets: false, vulnerabilities: false };
    assert.deepEqual(await same(one, other), never);
    assert.deepEqual(await same(one, start), never);
    await assert.rejects(same("0".repeat(39) + "1", other));
  });
});
