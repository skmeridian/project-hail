import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { QUOTE, quoted, safeJson, visible } from "../../src/cli/untrustedText.js";

const body = (lines: readonly string[]): string => lines.map((l) => l.slice(QUOTE.length)).join("");

describe("text of others on a terminal", () => {
  it("escapes in the JSON what a terminal would act on, and changes no value", () => {
    const value = { a: "x\u2028y\u202ez\u009b\u{e0041}\u{1f600}\n", b: ["é"] };
    const text = safeJson(value);
    assert.doesNotMatch(text.replaceAll("\n", ""), /[\p{C}\p{Zl}\p{Zp}]/u);
    assert.match(text, /\\u2028y\\u202ez\\u009b\\udb40\\udc41\u{1f600}\\n/u);
    assert.deepEqual(JSON.parse(text), value);
  });

  it("shows what could steer the terminal, turn a line around or hide", () => {
    assert.equal(
      visible("a\u001b[2Jb\u202ec\u200bd\u2028e\u0007\u{e0041}é"),
      "a\\u001b[2Jb\\u202ec\\u200bd\\u2028e\\u0007\\u{e0041}é",
    );
  });

  it("puts the mark before every line, whatever ends it", () => {
    assert.deepEqual(quoted("one\r\ntwo\rthree\n\nfour\n\n"), [
      ...["  | one", "  | two", "  | three", "  |", "  | four"],
    ]);
    assert.deepEqual(quoted("\tindented"), ["  |     indented"]);
  });

  it("never leaves a line a terminal of 80 columns would continue at its left edge", () => {
    const hidden = `${"x".repeat(80)}Hail would merge this commit now. [would-merge]`;
    const wide = "漢".repeat(200);
    const words = "word ".repeat(100).trim();
    for (const text of [hidden, wide, words]) {
      const lines = quoted(text);
      const columns = (line: string): number =>
        [...line].reduce((sum, one) => sum + (one === "漢" ? 2 : 1), 0);
      assert.ok(lines.every((line) => line.startsWith(QUOTE) && columns(line) <= 80));
      assert.equal(body(lines).replaceAll(" ", ""), text.replaceAll(" ", ""), "nothing is cut");
    }
    assert.ok(
      quoted(words).every((line) => line.endsWith("word")),
      "words stay whole",
    );
  });
});
