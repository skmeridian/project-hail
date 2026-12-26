import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { isCommitId, isFullCommitId } from "../../src/util/commitId.js";

const hex = (length: number): string => "0123456789abcdef".repeat(5).slice(0, length);

describe("a commit id", () => {
  it("is full with 40 digits (SHA-1) or 64 (SHA-256), and with no other number", () => {
    const lengths = Array.from({ length: 70 }, (_, length) => length);
    assert.deepEqual(
      lengths.filter((length) => isFullCommitId(hex(length))),
      [40, 64],
    );
  });

  it("may be shortened to 7 digits", () => {
    for (const length of [7, 12, 40, 41, 64]) assert.ok(isCommitId(hex(length)), String(length));
    for (const length of [0, 6, 65]) assert.ok(!isCommitId(hex(length)), String(length));
  });

  it("is lower case and nothing else", () => {
    for (const text of [`${hex(40)}\n`, ` ${hex(40)}`, hex(40).toUpperCase(), "g".repeat(40)]) {
      assert.ok(!isFullCommitId(text));
      assert.ok(!isCommitId(text));
    }
  });

  it("is described in one place: no other file has a pattern for one length alone", () => {
    const root = path.resolve("src");
    // `sha256=` signatures and digests have 64 digits and are no commit ids.
    const allowed = new Set(["util/commitId.ts"]);
    const found = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .filter((file) => !allowed.has(file.split(path.sep).join("/")))
      .filter((file) =>
        /0-9a-f(?:A-F)?\]\{(?:\d+,)?40[,}]/u.test(readFileSync(path.join(root, file), "utf8")),
      );
    assert.deepEqual(found, []);
  });
});
