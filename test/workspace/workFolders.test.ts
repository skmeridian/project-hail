import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { secureWorkFolders } from "../../src/workspace/workFolders.js";

describe(
  "the folders above the checkouts",
  { skip: process.platform === "win32" ? "POSIX ownership and mode bits" : false },
  () => {
    const inRoot = async (use: (root: string) => Promise<void>): Promise<void> => {
      const root = mkdtempSync(path.join(tmpdir(), "hail-folders-"));
      try {
        await use(root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    it("are made, and never stay writable for a group", () =>
      inRoot(async (root) => {
        const layout = { jobs: path.join(root, "jobs"), threads: path.join(root, "threads") };
        mkdirSync(layout.threads);
        chmodSync(layout.threads, 0o2775);
        await secureWorkFolders(layout);
        await secureWorkFolders(layout);
        assert.equal(lstatSync(layout.jobs).mode & 0o022, 0);
        assert.equal(lstatSync(layout.threads).mode & 0o022, 0);
        assert.notEqual(lstatSync(layout.threads).mode & 0o2000, 0);
      }));

    it("are refused when one is a link", () =>
      inRoot(async (root) => {
        const layout = { jobs: path.join(root, "jobs"), threads: path.join(root, "threads") };
        mkdirSync(path.join(root, "elsewhere"));
        symlinkSync(path.join(root, "elsewhere"), layout.threads);
        await assert.rejects(secureWorkFolders(layout), /not a folder of the worker/u);
      }));
  },
);
