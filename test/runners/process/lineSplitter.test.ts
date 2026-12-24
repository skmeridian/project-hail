import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LineSplitter } from "../../../src/runners/process/lineSplitter.js";

function split(chunks: readonly string[], maxLineChars?: number): string[] {
  const lines: string[] = [];
  const splitter = new LineSplitter((line) => lines.push(line), maxLineChars);
  for (const chunk of chunks) splitter.push(chunk);
  splitter.flush();
  return lines;
}

describe("LineSplitter", () => {
  it("strips LF and CRLF endings alike", () => {
    assert.deepEqual(split(["a\nb\r\nc\n"]), ["a", "b", "c"]);
  });

  it("joins a line split across chunks, including a CRLF split between CR and LF", () => {
    assert.deepEqual(split(["hel", "lo\r", "\nwor", "ld\n"]), ["hello", "world"]);
  });

  it("keeps empty lines and a carriage return inside a line", () => {
    assert.deepEqual(split(["a\n\n", "10%\r20%\n"]), ["a", "", "10%\r20%"]);
  });

  it("delivers an unterminated last line only on flush", () => {
    const lines: string[] = [];
    const splitter = new LineSplitter((line) => lines.push(line));
    splitter.push("done\npartial");
    assert.deepEqual(lines, ["done"]);
    splitter.flush();
    splitter.flush();
    assert.deepEqual(lines, ["done", "partial"]);
  });

  it("cuts text that never ends a line, so memory stays bounded", () => {
    assert.deepEqual(split(["abcdefgh", "ij"], 4), ["abcd", "efgh", "ij"]);
    assert.deepEqual(split(["abcdefghij\nk\n"], 4), ["abcd", "efgh", "ij", "k"]);
  });
});
