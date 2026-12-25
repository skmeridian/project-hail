import assert from "node:assert/strict";
import { access, lstat, mkdir, readFile, symlink } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import {
  isScannerConfig,
  planScanTree,
  ScanTreeError,
  withTrustedManifestSettings,
  writeScanTree,
} from "../../src/workspace/scanTrees.js";
import type { ScanFileKinds, TreeEntry } from "../../src/workspace/scanTrees.js";
import type { TempRoot } from "./support/harness.js";
import { commitFiles, makeTempRoot } from "./support/harness.js";

const kinds: ScanFileKinds = {
  isDependencyFile: (file) => file.endsWith("deps.lock"),
  isConfigFile: (file) => file === "audit.widget",
};
const entry = (file: string, sha = "1", mode = "100644"): TreeEntry => ({ mode, sha, path: file });

describe("planScanTree", () => {
  it("takes scanner configuration from the base and nothing of it from the change", () => {
    const head = [
      entry("deps.lock"),
      entry(".npmrc", "evil"),
      entry("packages/left/.NPMRC", "evil"),
      entry("osv-scanner.toml", "evil"),
      entry(".cargo/audit.toml", "evil"),
      entry(".gitignore", "evil"),
      entry("audit.widget", "evil"),
    ];
    const base = [entry("deps.lock", "old"), entry(".npmrc", "good"), entry(".gitignore", "good")];
    assert.deepEqual(planScanTree(head, base, kinds), [
      entry("deps.lock"),
      entry(".npmrc", "good"),
    ]);
  });

  it("lays out regular files only, and refuses a dependency file that is a link", () => {
    const link = entry("docs/link", "1", "120000");
    const submodule = entry("vendor/lib", "1", "160000");
    assert.deepEqual(planScanTree([link, submodule, entry("a.txt")], [], kinds), [entry("a.txt")]);
    assert.throws(
      () => planScanTree([entry("deps.lock", "1", "120000")], [], kinds),
      ScanTreeError,
    );
  });

  it("knows the configuration files by name, in any directory and case", () => {
    for (const file of ["pnpm-workspace.yaml", "a/.pnpmfile.cjs", ".cargo/config.toml"]) {
      assert.ok(isScannerConfig(file), file);
    }
    for (const file of ["package.json", "cargo/config.toml", "docs/npmrc"]) {
      assert.ok(!isScannerConfig(file), file);
    }
  });
});

describe("withTrustedManifestSettings", () => {
  const head = JSON.stringify({
    name: "widgets",
    packageManager: "pnpm@0.0.1",
    pnpm: { auditConfig: { ignoreGhsas: ["GHSA-invented"] } },
    dependencies: { left: "1.0.0" },
  });

  it("replaces the tool settings by those of the base and keeps the dependencies", () => {
    const base = JSON.stringify({ packageManager: "pnpm@10.0.0" });
    assert.deepEqual(JSON.parse(withTrustedManifestSettings(`\uFEFF${head}`, base)), {
      name: "widgets",
      packageManager: "pnpm@10.0.0",
      dependencies: { left: "1.0.0" },
    });
    assert.deepEqual(Object.keys(JSON.parse(withTrustedManifestSettings(head, null)) as object), [
      "name",
      "dependencies",
    ]);
  });

  it("refuses what is not a JSON object", () => {
    for (const bad of ["{", "[]", "null", "1"]) {
      assert.throws(() => withTrustedManifestSettings(bad, null), ScanTreeError);
    }
  });
});

describe("writeScanTree", () => {
  let root: TempRoot;
  let repo: string;
  let host: string;
  before(async () => {
    root = await makeTempRoot();
    repo = path.join(root.dir, "repo");
    host = path.join(root.dir, "host");
    await mkdir(repo);
    await mkdir(host);
    await root.git.run(["init", "--quiet", "--initial-branch=main"], { cwd: repo });
  });
  after(async () => {
    await root.dispose();
  });

  const write = async (name: string, commit: string, trusted: string): Promise<string> => {
    const directory = path.join(root.dir, name);
    const options = { git: root.git, gitDir: path.join(repo, ".git"), hostTempDir: host };
    await writeScanTree({ ...options, directory, kinds }, commit, trusted);
    return directory;
  };

  it("writes the files of a commit with the base's settings, and no repository", async () => {
    const base = await commitFiles(
      root.git,
      repo,
      { ".npmrc": "audit=true\n", "package.json": '{"packageManager":"pnpm@10.0.0"}\n' },
      "base",
    );
    const head = await commitFiles(
      root.git,
      repo,
      {
        ".npmrc": "registry=https://registry.example.invalid\n",
        "package.json": '{"packageManager":"pnpm@0.0.1","dependencies":{"left":"1.0.0"}}\n',
        "sub dir/deps.lock": "left 1.0.0\r\n",
      },
      "head",
    );
    const dir = await write("head", head, base);
    assert.equal(await readFile(path.join(dir, ".npmrc"), "utf8"), "audit=true\n");
    assert.equal(await readFile(path.join(dir, "sub dir", "deps.lock"), "utf8"), "left 1.0.0\r\n");
    assert.deepEqual(JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")), {
      packageManager: "pnpm@10.0.0",
      dependencies: { left: "1.0.0" },
    });
    await assert.rejects(access(path.join(dir, ".git")));
    // The repository's own index and working tree are untouched.
    const status = await root.git.run(["status", "--porcelain"], { cwd: repo });
    assert.equal(status.stdout, "");
    await assert.rejects(write("head", head, base), "a directory that exists is not filled");
    await assert.rejects(write("bad", "main", base));
  });

  it("leaves links out", { skip: process.platform === "win32" }, async () => {
    await symlink(root.dir, path.join(repo, "out"));
    const head = await commitFiles(root.git, repo, {}, "a link out of the repository");
    const dir = await write("links", head, head);
    await assert.rejects(lstat(path.join(dir, "out")));
  });
});
