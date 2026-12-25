import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { EMPTY_ALLOW_LIST } from "../../src/security/allowList.js";
import { parseUnifiedDiff } from "../../src/security/diff.js";
import { scanDiff } from "../../src/security/scan.js";
import { HistoryUnreadableError, readHistory } from "../../src/workspace/history.js";
import { SAMPLES } from "../security/samples.js";
import type { TempRoot } from "./support/harness.js";
import { commitFiles, makeTempRoot, TEST_IDENTITY } from "./support/harness.js";

let root: TempRoot;
let next = 0;

before(async () => {
  root = await makeTempRoot();
});

after(async () => {
  await root.dispose();
});

const secretLine = (): string => {
  const line = SAMPLES.find((sample) => sample.ruleId === "assigned-secret")?.line;
  assert.ok(line !== undefined);
  return `${line}\n`;
};

/** A repository on `main` with one commit, and helpers bound to it. */
async function repository() {
  const dir = path.join(root.dir, `history-${String((next += 1))}`);
  await mkdir(dir);
  const git = async (...args: string[]): Promise<string> =>
    (await root.git.run(args, { cwd: dir, identity: TEST_IDENTITY })).stdout.trim();
  await git("init", "--quiet", "--initial-branch=main");
  const commit = (files: Record<string, string>, message = "change"): Promise<string> =>
    commitFiles(root.git, dir, files, message);
  const base = await commit({ "README.md": "widgets\n" });
  return {
    dir,
    git,
    commit,
    base,
    read: (from: string, to: string) => readHistory(root.git, { cwd: dir }, from, to),
  };
}

describe("readHistory", () => {
  it("shows what every commit adds, also when a later one removes it", async () => {
    const repo = await repository();
    const added = await repo.commit({ "src/a.txt": secretLine() });
    const head = await repo.commit({ "src/a.txt": "clean\n" });
    const text = await repo.read(repo.base, head);
    const scan = scanDiff(text, EMPTY_ALLOW_LIST);
    assert.deepEqual(scan.findings, [
      { ruleId: "assigned-secret", path: "src/a.txt", line: 1, origin: "added", commit: added },
    ]);
    assert.equal(scan.incomplete, undefined);
    assert.equal(await repo.read(head, head), "");
  });

  it("shows a file that an attribute marks as binary, and one with NUL bytes", async () => {
    const repo = await repository();
    const utf16 = [...secretLine()].map((char) => `${char}\0`).join("");
    const head = await repo.commit({
      ".gitattributes": "*.txt binary -diff\n",
      "a.txt": secretLine(),
      "wide.dat": utf16,
    });
    const scan = scanDiff(await repo.read(repo.base, head), EMPTY_ALLOW_LIST);
    assert.deepEqual(scan.findings.map((finding) => finding.path).sort(), ["a.txt", "wide.dat"]);
    assert.equal(scan.incomplete, undefined);
  });

  it("blames a merge for what its author added, not for what the base brought", async () => {
    const repo = await repository();
    await repo.git("checkout", "--quiet", "-b", "topic");
    await repo.commit({ "src/topic.txt": "topic\n" });
    await repo.git("checkout", "--quiet", "main");
    const main = await repo.commit({ "src/base.txt": "from the base\n" });
    await repo.git("checkout", "--quiet", "topic");
    await repo.git("merge", "--quiet", "--no-ff", "--no-commit", "main");
    await writeFile(path.join(repo.dir, "src", "evil.txt"), secretLine());
    await repo.git("add", "--all");
    await repo.git("commit", "--quiet", "-m", "merge");
    const head = await repo.git("rev-parse", "HEAD");

    // Read from the old base: main's own commit is in the range, the merge does not repeat it.
    const text = await repo.read(main, head);
    assert.doesNotMatch(text, /from the base/u);
    const parsed = parseUnifiedDiff(text);
    assert.deepEqual([...parsed.files].sort(), ["src/evil.txt", "src/topic.txt"]);
    assert.equal(parsed.touched.find((file) => file.path === "src/evil.txt")?.commit, head);
    assert.equal(scanDiff(text, EMPTY_ALLOW_LIST).findings.length, 1);
  });

  it("refuses a merge of more than two parents instead of skipping it", async () => {
    const repo = await repository();
    for (const name of ["one", "two"]) {
      await repo.git("checkout", "--quiet", "-b", name, repo.base);
      await repo.commit({ [`${name}.txt`]: `${name}\n` });
    }
    await repo.git("checkout", "--quiet", "-b", "topic", repo.base);
    await repo.commit({ "topic.txt": "topic\n" });
    await repo.git("merge", "--quiet", "-m", "octopus", "one", "two");
    const head = await repo.git("rev-parse", "HEAD");
    await assert.rejects(repo.read(repo.base, head), HistoryUnreadableError);
  });

  it("shows a first commit that has no parent, and refuses an unknown commit", async () => {
    const repo = await repository();
    await repo.git("checkout", "--quiet", "--orphan", "other");
    await rm(path.join(repo.dir, "README.md"));
    const head = await repo.commit({ "root.txt": "a new root\n" });
    assert.match(await repo.read(repo.base, head), /\+a new root/u);
    await assert.rejects(repo.read("0".repeat(40), head));
    await assert.rejects(repo.read("main", head));
  });
});
