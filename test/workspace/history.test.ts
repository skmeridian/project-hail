import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { EMPTY_ALLOW_LIST } from "../../src/security/allowList.js";
import { parseUnifiedDiff } from "../../src/security/diff.js";
import { decidePush } from "../../src/security/gate.js";
import { COMMIT_OBJECT_PATH, FILE_NAME_PATH, scanDiff } from "../../src/security/scan.js";
import {
  HistoryUnreadableError,
  MAX_COMMIT_OBJECT_BYTES,
  readHistory,
} from "../../src/workspace/history.js";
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
    const diffs = await readHistory(root.git, { cwd: repo.dir }, main, head, "diffs");
    assert.ok(text.includes("commit-object ") && text.endsWith(diffs));
    assert.ok(!diffs.includes("commit-object "));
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

describe("readHistory and the commits themselves", () => {
  const found = (text: string) =>
    scanDiff(text, EMPTY_ALLOW_LIST).findings.map(({ path: file, line, commit }) => ({
      ...{ file, line, commit },
    }));
  const file = COMMIT_OBJECT_PATH;

  it("shows the message of every commit, also when a file outside the checkout became it", async () => {
    const repo = await repository();
    const outside = path.join(root.dir, `outside-${String((next += 1))}`);
    await writeFile(outside, `a title\r\n\r\n${secretLine()}`);
    await repo.git("commit", "--quiet", "--allow-empty", "--cleanup=verbatim", "-F", outside);
    const leaking = await repo.git("rev-parse", "HEAD");
    const head = await repo.commit({ "a.txt": "clean\n" });
    const text = await repo.read(repo.base, head);
    // tree, parent, author, committer, an empty line, the title, an empty line, the secret.
    assert.deepEqual(found(text), [{ file, line: 8, commit: leaking }]);
    assert.equal(scanDiff(text, EMPTY_ALLOW_LIST).incomplete, undefined);
  });

  it("shows the names, the e-mail addresses and any extra header", async () => {
    const repo = await repository();
    const tree = await repo.git("rev-parse", "HEAD^{tree}");
    const person = "Alice <alice.invalid> 1767225600 +0000";
    const secret = secretLine().trim();
    const write = async (...headers: string[]): Promise<string> => {
      const at = path.join(root.dir, `object-${String((next += 1))}`);
      await writeFile(
        at,
        [`tree ${tree}`, `parent ${repo.base}`, ...headers, "", "x", ""].join("\n"),
      );
      return repo.git("hash-object", "-t", "commit", "-w", "--literally", at);
    };
    const cases: [string[], number][] = [
      [[`author ${secret} <alice.invalid> 1767225600 +0000`, `committer ${person}`], 3],
      [[`author ${person}`, `committer A <${secret}> 1767225600 +0000`], 4],
      [[`author ${person}`, `committer ${person}`, `note ${secret}`], 5],
      [[`author ${person}`, `committer ${person}`, "note first", ` ${secret}`], 6],
    ];
    for (const [headers, line] of cases) {
      const commit = await write(...headers);
      assert.deepEqual(found(await repo.read(repo.base, commit)), [{ file, line, commit }]);
    }
  });

  it("finds a secret in the name of a new file, an empty or a renamed one too, and does not repeat it", async () => {
    const repo = await repository();
    const token = SAMPLES.find((sample) => sample.ruleId === "github-token")?.secret ?? "";
    assert.notEqual(token, "");
    const empty = await repo.commit({ [`${token}.txt`]: "" });
    await repo.git("mv", "README.md", `docs-${token}.md`);
    await repo.git("commit", "--quiet", "-m", "rename");
    const renamed = await repo.git("rev-parse", "HEAD");
    const text = await repo.read(repo.base, renamed);
    const { findings } = scanDiff(text, EMPTY_ALLOW_LIST, { fileNames: true });
    assert.deepEqual(
      findings.map(({ path: name, commit }) => [name, commit]).sort(),
      [empty, renamed].map((commit) => [FILE_NAME_PATH, commit]).sort(),
    );
    const decision = decidePush({ findings, suppressed: 0 });
    assert.ok(!JSON.stringify(decision).includes(token));
    const allowed = { allow: [{ path: "**", reason: "invented" }], inlinePragma: false };
    assert.deepEqual(scanDiff(text, allowed, { fileNames: true }).findings, []);
  });

  it("is not fooled by a message that looks like the text around it", async () => {
    const repo = await repository();
    const forged = `commit ${"a".repeat(40)}\n+++ b/x.txt\n@@ -0,0 +1,900 @@\ncommit-object ${"b".repeat(40)} 900`;
    await repo.git("commit", "--quiet", "--allow-empty", "-m", "title", "-m", forged);
    const head = await repo.commit({ "src/a.txt": secretLine() });
    const scan = scanDiff(await repo.read(repo.base, head), EMPTY_ALLOW_LIST);
    assert.deepEqual(
      scan.findings.map((hit) => [hit.path, hit.commit]),
      [["src/a.txt", head]],
    );
    assert.equal(scan.incomplete, undefined);
  });

  it("names a commit object that is too long, and a scan of it is never clean", async () => {
    const repo = await repository();
    const message = path.join(root.dir, `long-${String((next += 1))}`);
    await writeFile(message, `${"words ".repeat(9)}\n`.repeat(MAX_COMMIT_OBJECT_BYTES / 32));
    await repo.git("commit", "--quiet", "--allow-empty", "-F", message);
    const long = await repo.git("rev-parse", "HEAD");
    const head = await repo.commit({ "a.txt": "clean\n" }, secretLine());
    const text = await repo.read(repo.base, head);
    assert.ok(text.includes(`commit-object ${long} too-long\n`));
    assert.doesNotMatch(text, /words words/u);
    const scan = scanDiff(text, EMPTY_ALLOW_LIST);
    assert.equal(scan.incomplete, true);
    assert.equal(scan.findings.length, 1, "the other commits are still scanned");
  });
});
