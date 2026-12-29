import assert from "node:assert/strict";
import {
  linkSync,
  lstatSync,
  chmodSync,
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  isSameOwnedObject,
  shareAgentTree,
  shareHostObjects,
} from "../../src/workspace/agentTree.js";

function temp(): string {
  return mkdtempSync(path.join(tmpdir(), "hail-tree-"));
}

describe(
  "agent tree",
  { skip: process.platform === "win32" ? "POSIX ownership and mode bits" : false },
  () => {
    it("leaves links alone while sharing an agent tree", async () => {
      const dir = temp();
      try {
        writeFileSync(path.join(dir, "note"), "x");
        writeFileSync(path.join(dir, "program"), "#!/bin/sh\ntrue\n");
        chmodSync(path.join(dir, "program"), 0o750);
        linkSync(path.join(dir, "note"), path.join(dir, "again"));
        const beforeHardLinkMode = lstatSync(path.join(dir, "note")).mode & 0o777;
        symlinkSync("note", path.join(dir, "link"));
        await shareAgentTree(dir);
        assert.equal(lstatSync(path.join(dir, "link")).isSymbolicLink(), true);
        assert.equal(lstatSync(path.join(dir, "again")).nlink, 2);
        assert.equal(lstatSync(path.join(dir, "note")).mode & 0o777, beforeHardLinkMode);
        assert.equal(lstatSync(path.join(dir, "program")).mode & 0o111, 0o110);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("rejects an opened link that replaced the file seen by lstat", () => {
      const dir = temp();
      try {
        const original = path.join(dir, "original");
        const target = path.join(dir, "target");
        const swapped = path.join(dir, "swapped");
        writeFileSync(original, "owned");
        writeFileSync(target, "other");
        const before = lstatSync(original);
        symlinkSync(target, swapped);
        const after = lstatSync(swapped);
        assert.equal(isSameOwnedObject(before, after, process.getuid?.() ?? -1, false), false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("shares a checkout with the group and opens only git objects beside it", async () => {
      const dir = temp();
      try {
        const repo = path.join(dir, "work", "repo");
        const objects = path.join(dir, "host", "jobs", "one", "git", "objects", "ab");
        mkdirSync(repo, { recursive: true });
        mkdirSync(objects, { recursive: true });
        writeFileSync(path.join(repo, "file"), "x");
        writeFileSync(path.join(dir, "host", "jobs", "one", "git", "config"), "secret");
        mkdirSync(path.join(dir, "host", "transcripts"), { recursive: true });
        writeFileSync(path.join(objects, "cd"), "blob");
        await shareAgentTree(repo);
        await shareHostObjects(
          path.join(dir, "host"),
          path.join(dir, "host", "jobs", "one", "git"),
        );
        assert.equal(lstatSync(repo).mode & 0o7777, 0o2770);
        assert.equal(lstatSync(path.join(repo, "file")).mode & 0o666, 0o660);
        assert.equal(lstatSync(path.join(dir, "host")).mode & 0o077, 0o011);
        assert.equal(lstatSync(path.join(dir, "host", "transcripts")).mode & 0o077, 0);
        assert.equal(
          lstatSync(path.join(dir, "host", "jobs", "one", "git", "config")).mode & 0o077,
          0,
        );
        assert.equal(lstatSync(path.join(objects, "cd")).mode & 0o077, 0o044);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("closes no live checkout in either mode, and nothing else stays open", async () => {
      const host = temp();
      try {
        const at = (...parts: string[]): string => path.join(host, ...parts);
        const lives = [at("threads", "a"), at("jobs", "b"), at("threads", "c")];
        for (const live of lives) {
          mkdirSync(path.join(live, "git", "objects"), { recursive: true });
          await shareHostObjects(host, path.join(live, "git"));
        }
        mkdirSync(at("transcripts"));
        chmodSync(at("transcripts"), 0o711);
        await shareHostObjects(host, path.join(lives[1] ?? "", "git"));
        for (const live of [...lives, at("jobs"), at("threads")])
          assert.equal(lstatSync(live).mode & 0o077, 0o011, live);
        assert.equal(lstatSync(at("transcripts")).mode & 0o077, 0);
      } finally {
        rmSync(host, { recursive: true, force: true });
      }
    });

    it("keeps an already opened sibling job readable when another job shares its objects", async () => {
      const host = temp();
      try {
        const firstObjects = path.join(host, "jobs", "one", "git", "objects");
        const secondObjects = path.join(host, "jobs", "two", "git", "objects");
        mkdirSync(firstObjects, { recursive: true });
        mkdirSync(secondObjects, { recursive: true });
        const object = path.join(firstObjects, "ab", "cd");
        mkdirSync(path.dirname(object), { recursive: true });
        writeFileSync(object, "object");
        const unopened = path.join(host, "jobs", "three");
        mkdirSync(unopened);
        chmodSync(unopened, 0o2770);
        await shareHostObjects(host, path.join(host, "jobs", "one", "git"));
        await shareHostObjects(host, path.join(host, "jobs", "two", "git"));
        assert.equal(lstatSync(path.join(host, "jobs", "one")).mode & 0o077, 0o011);
        assert.equal(lstatSync(path.join(host, "jobs", "two")).mode & 0o077, 0o011);
        assert.equal(lstatSync(unopened).mode & 0o077, 0);
      } finally {
        rmSync(host, { recursive: true, force: true });
      }
    });
  },
);
