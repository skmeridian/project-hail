import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { LogTrimOptions } from "../../../src/pipeline/checks/index.js";
import { DEFAULT_LOG_TRIM, trimFailureLog } from "../../../src/pipeline/checks/index.js";

const small: LogTrimOptions = {
  maxLines: 6,
  maxLineChars: 20,
  contextBefore: 1,
  contextAfter: 1,
  markers: ["error", "not ok"],
};

function numbered(count: number, special: Readonly<Record<number, string>> = {}): string[] {
  return Array.from({ length: count }, (_, i) => special[i] ?? `line ${String(i)}`);
}

describe("trimFailureLog", () => {
  it("returns a short log unchanged", () => {
    const result = trimFailureLog("compile\nerror: boom\ndone", DEFAULT_LOG_TRIM);
    assert.deepEqual(result, {
      text: "compile\nerror: boom\ndone",
      truncated: false,
      totalLines: 3,
      omittedLines: 0,
      foundFailure: true,
    });
  });

  it("keeps the failing section with context and notes both cuts", () => {
    const lines = numbered(20, { 10: "ERROR: boom" });
    const result = trimFailureLog(lines.join("\n"), small);
    assert.equal(
      result.text,
      [
        "[... 9 lines omitted ...]",
        "line 9",
        "ERROR: boom",
        "line 11",
        "[... 8 lines omitted ...]",
      ].join("\n"),
    );
    assert.equal(result.truncated, true);
    assert.equal(result.totalLines, 20);
    assert.equal(result.omittedLines, 17);
  });

  it("gives the same text for CRLF, LF and CR line endings", () => {
    const lines = numbered(20, { 10: "ERROR: boom" });
    const lf = trimFailureLog(lines.join("\n"), small);
    assert.deepEqual(trimFailureLog(lines.join("\r\n"), small), lf);
    assert.deepEqual(trimFailureLog(lines.join("\r"), small), lf);
    assert.equal(lf.text.includes("\r"), false);
  });

  it("drops the middle of a section that is still too long", () => {
    const lines = numbered(40, { 5: "error one", 30: "not ok two" });
    const result = trimFailureLog(lines.join("\n"), small);
    assert.equal(
      result.text,
      [
        "[... 4 lines omitted ...]",
        "line 4",
        "error one",
        "line 6",
        "[... 22 lines omitted ...]",
        "line 29",
        "not ok two",
        "line 31",
        "[... 8 lines omitted ...]",
      ].join("\n"),
    );
    assert.equal(result.omittedLines, 34);
  });

  it("keeps the tail when no failure line is found", () => {
    const result = trimFailureLog(numbered(10).join("\n"), small);
    assert.equal(result.foundFailure, false);
    assert.equal(result.text, ["[... 4 lines omitted ...]", ...numbered(10).slice(4)].join("\n"));
  });

  it("cuts over-long lines and says so", () => {
    const result = trimFailureLog(`error ${"x".repeat(100)}`, small);
    assert.equal(result.text, `error ${"x".repeat(14)} [... line cut ...]`);
    assert.equal(result.truncated, true);
    assert.equal(result.omittedLines, 0);
  });

  it("removes colour escape sequences and trailing blank lines", () => {
    const result = trimFailureLog("\u001b[31merror\u001b[0m: boom\n\n  \n", small);
    assert.equal(result.text, "error: boom");
    assert.equal(result.totalLines, 1);
  });

  it("matches markers without regard to case", () => {
    assert.equal(trimFailureLog("Not OK 3 - adds", small).foundFailure, true);
  });

  it("handles an empty log", () => {
    assert.deepEqual(trimFailureLog("", small), {
      text: "",
      truncated: false,
      totalLines: 0,
      omittedLines: 0,
      foundFailure: false,
    });
  });

  it("never keeps more log lines than the limit, whatever the input", () => {
    for (const total of [1, 5, 6, 7, 50, 500]) {
      for (const limit of [1, 2, 3, 6]) {
        const lines = numbered(total, { 0: "error first", [total - 1]: "error last" });
        const result = trimFailureLog(lines.join("\n"), { ...small, maxLines: limit });
        const kept = result.text.split("\n").filter((l) => !l.startsWith("[... "));
        assert.ok(kept.length <= limit, `${String(total)} lines, limit ${String(limit)}`);
        assert.equal(result.omittedLines, total - kept.length);
        assert.equal(result.truncated, kept.length < total);
      }
    }
  });

  it("treats nonsense limits as the smallest usable ones", () => {
    const result = trimFailureLog("a\nerror b\nc", { ...small, maxLines: 0, maxLineChars: -5 });
    assert.equal(result.text.split("\n").filter((l) => !l.startsWith("[... ")).length, 1);
  });
});
