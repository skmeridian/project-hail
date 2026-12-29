import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { shareAgentTree } from "../../src/workspace/agentTree.js";
import { removeTree } from "../../src/workspace/remove.js";
import { walkSecureTree } from "../../src/workspace/secureTree.js";

const linux = process.platform === "linux";

function fixture(): { readonly base: string; readonly root: string; readonly outside: string } {
  const base = mkdtempSync(path.join(tmpdir(), "hail-secure-tree-"));
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(path.join(outside, "keep"), "safe");
  chmodSync(path.join(outside, "keep"), 0o600);
  return { base, root, outside };
}

function swap(root: string, outside: string): Promise<void> {
  const entry = path.join(root, "entry");
  renameSync(entry, path.join(root, "saved"));
  symlinkSync(outside, entry);
  return Promise.resolve();
}

describe(
  "secure Linux tree operations",
  { skip: linux ? false : "Linux descriptor walking" },
  () => {
    it("shares and removes files whose names are not valid UTF-8", async () => {
      const { base, root } = fixture();
      try {
        const tree = path.join(root, "tree");
        const odd = Buffer.concat([Buffer.from(`${tree}/caf`), Buffer.from([0xe9])]);
        const inside = Buffer.concat([odd, Buffer.from("/"), Buffer.from([0xff])]);
        mkdirSync(tree);
        mkdirSync(odd);
        writeFileSync(inside, "x");
        chmodSync(inside, 0o600);
        await shareAgentTree(tree);
        assert.equal(lstatSync(inside).mode & 0o777, 0o660);
        await removeTree(root, tree, { retries: 0 });
        assert.equal(existsSync(tree), false);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });

    it("does not share an outside directory swapped in after listing", async () => {
      const { base, root, outside } = fixture();
      try {
        mkdirSync(path.join(root, "entry"));
        writeFileSync(path.join(root, "entry", "inside"), "x");
        await shareAgentTree(root, {
          afterList: (dir) => (dir === root ? swap(root, outside) : Promise.resolve()),
        });
        assert.equal(lstatSync(path.join(outside, "keep")).mode & 0o777, 0o600);
        assert.equal(lstatSync(path.join(outside, "keep")).isFile(), true);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });

    it("opens listed entries through the held folder after a link swap", async () => {
      const { base, root, outside } = fixture();
      try {
        mkdirSync(path.join(root, "entry"));
        writeFileSync(path.join(root, "entry", "inside"), "inside");
        const opened: string[] = [];
        await walkSecureTree(
          root,
          (entry) => {
            if (entry.link || entry.directory) return Promise.resolve();
            opened.push(readFileSync(entry.path, "utf8"));
            return Promise.resolve();
          },
          {
            afterList: (dir) => (dir === root ? swap(root, outside) : Promise.resolve()),
          },
        );
        assert.deepEqual(opened, []);
        assert.equal(readFileSync(path.join(outside, "keep"), "utf8"), "safe");
        assert.equal(lstatSync(path.join(outside, "keep")).mode & 0o777, 0o600);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });

    it("deletes a swapped link without entering its outside target", async () => {
      const { base, root, outside } = fixture();
      try {
        const tree = path.join(root, "tree");
        mkdirSync(path.join(tree, "entry"), { recursive: true });
        writeFileSync(path.join(tree, "entry", "inside"), "x");
        // The folder that was moved aside is new after the listing, so a second try removes it.
        let swaps = 0;
        await removeTree(root, tree, {
          retryDelayMs: 1,
          afterList: (dir) => {
            if (dir !== tree || swaps > 0) return Promise.resolve();
            swaps += 1;
            return swap(tree, outside);
          },
        });
        assert.equal(existsSync(tree), false);
        assert.equal(lstatSync(path.join(outside, "keep")).isFile(), true);
        assert.equal(readFileSync(path.join(outside, "keep"), "utf8"), "safe");
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  },
);
