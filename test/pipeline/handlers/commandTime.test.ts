import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commitsNamed, namesHead } from "../../../src/pipeline/handlers/commandTime.js";

describe("the commit a command names", () => {
  for (const head of ["ab".repeat(20), "ab".repeat(32)]) {
    it(`is the head, in full or shortened to 7, with ${String(head.length)} digits`, () => {
      for (const word of [head, head.toUpperCase(), head.slice(0, 7), head.slice(0, 40)]) {
        const named = commitsNamed(`bot:extend ${word}`, "bot:extend");
        assert.deepEqual(named, [word.toLowerCase()]);
        assert.ok(namesHead(named, head), word);
      }
      for (const word of [head.slice(0, 6), `${head}ab`, "cd".repeat(20)]) {
        assert.ok(!namesHead([word], head), word);
      }
    });
  }
});
