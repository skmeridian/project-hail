import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { tailBytes } from "../../../src/forge/logTail.js";
import { failureLogText, plainLogText } from "../../../src/pipeline/checks/index.js";
import { SecretValueRegistry } from "../../../src/secrets/index.js";
import { inventedValue } from "../../fakes/secrets.js";
import { assertLinear } from "../../util/growth.js";

const ESC = "\u001b";
const known = inventedValue("ci-log", 24);
// Assembled at run time so no literal here has the format of a credential.
const shaped = ["gh", "p_"].join("") + "x9Yz".repeat(9);

function prepare(log: string, maxBytes = 10_000, check = "build"): string {
  const registry = new SecretValueRegistry();
  registry.register(known);
  return failureLogText(log, { check, maxBytes, locate: (text) => registry.spans(text) }) ?? "";
}

/** No run of eight characters of the value is left, however it is broken up. */
function assertGone(text: string, value: string): void {
  const squeezed = text.replace(/\s/gu, "");
  for (let i = 0; i + 8 <= value.length; i += 1) {
    assert.ok(!squeezed.includes(value.slice(i, i + 8)), `part ${String(i)} is left in: ${text}`);
  }
}

const halves = (value: string, between: string): string =>
  value.slice(0, 11) + between + value.slice(11);

describe("failureLogText", () => {
  for (const [name, value] of [
    ["known by value", known],
    ["known by shape", shaped],
  ] as const) {
    it(`removes a secret ${name}, whole or split`, () => {
      const splits: Readonly<Record<string, string>> = {
        whole: "",
        colour: `${ESC}[0m${ESC}[1;31m`,
        "colour with colons": `${ESC}[38:5:196m`,
        "eight-bit colour": "\u009b31m",
        hyperlink: `${ESC}]8;;https://ci.example${ESC}\\`,
        "title ended by a bell": `${ESC}]0;title\u0007`,
        "charset switch": `${ESC}(B`,
        "zero-width space": "\u200b",
        "null byte": "\0",
        "line feed": "\n",
        "CR LF": "\r\n",
        "lone CR": "\r",
        "wrapped and indented": "  \r\n    ",
        "wrapped under a timestamp": "\n2026-01-02T03:04:05.1234567Z ",
        "colour and a line break": `${ESC}[0m\r\n${ESC}[31m`,
      };
      for (const [how, between] of Object.entries(splits)) {
        const text = prepare(`error: before\nusing ${halves(value, between)} now\nafter\n`);
        assertGone(text, value);
        assert.match(text, /error: before\nusing \[REDACTED:log-secret\] now\nafter/u, how);
      }
    });
  }

  it("removes a secret wrapped over several lines from a line start", () => {
    for (const value of [known, shaped]) {
      const wrapped = value.match(/.{1,10}/gu)?.join("\n") ?? "";
      const text = prepare(`plain word\n${wrapped}\n\nerror: boom`);
      assertGone(text, value);
      assert.match(text, /^plain word\n/u);
      assert.match(text, /error: boom$/u);
    }
  });

  it("leaves nothing of a private key, wherever the download was cut", () => {
    // Encoded digests of invented words: the look of a key, and no key.
    const digest = (word: string): string => createHash("sha512").update(word).digest("base64");
    const body = [...["a", "b", "c"].map((word) => digest(word).slice(0, 64)), "Qm9ndXM5eA=="];
    const mark = (edge: string): string => `-----${edge} ${["PRIVATE", "KEY"].join(" ")}-----`;
    for (const eol of ["\n", "\r\n", "\n2026-01-02T03:04:05.1234567Z "]) {
      const log = [mark("BEGIN"), ...body, mark("END"), "error: boom", "done"].join(eol);
      for (let max = 40; max <= log.length + 10; max += 1) {
        const text = prepare(tailBytes(log, max));
        for (const line of body) {
          for (let at = 0; at + 8 <= line.length; at += 1) {
            assert.ok(!text.includes(line.slice(at, at + 8)), `limit ${String(max)}: ${text}`);
          }
        }
        if (max > 130) assert.match(text, /error: boom\ndone$/u);
      }
    }
  });

  it("does not take ordinary lines for the rest of a key", () => {
    const log = `error\nbuild\nsrc/widgets/index\n${"a1".repeat(32)}\nTests failed\n`;
    assert.equal(prepare(log), log.trimEnd());
  });

  it("redacts before it cuts, wherever the cut falls", () => {
    const log = `error ${"x".repeat(380)} ${known}\n${"y".repeat(50)} ${shaped} end`;
    for (let max = 0; max < 600; max += 7) {
      const text = prepare(log, max);
      assert.ok(Buffer.byteLength(text) <= max);
      assertGone(text, known);
      assertGone(text, shaped);
    }
  });

  it("keeps the first errors and the end within the limit, and says what is missing", () => {
    const lines = Array.from({ length: 3_000 }, (_, i) => `step ${String(i)} ${"é".repeat(40)}`);
    lines[700] = "error: the cause";
    lines.push("Process completed with exit code 1.");
    const text = prepare(lines.join("\r\n"), 4_000);
    assert.ok(Buffer.byteLength(text) <= 4_000);
    assert.match(text, /error: the cause/u);
    assert.match(text, /exit code 1\.$/u);
    assert.match(text, /^\[\.\.\. \d+ lines omitted \.\.\.\]/u);
  });

  it("takes the section of the job the check is named after", () => {
    const log = "=== job lint (1) ===\nerror: lint\n=== job build (2) ===\nerror: build\n";
    assert.equal(prepare(log), "=== job build (2) ===\nerror: build");
    assert.match(prepare(log, 1_000, "deploy"), /error: lint[\s\S]*error: build/u);
  });

  it("reads a log in time that grows with its length", () => {
    const read = (log: string) => prepare(`${log}!-----END RSA PRIVATE KEY-----`, 1_000);
    assertLinear(read, ["A", "A!", "\uFFFD", "\uFFFD!", "=\n", "-----END RSA PRIVATE KEY-----"]);
    assertLinear((log) => prepare(`${log}!`, log.length * 3 - 1), ["\uFFFD"]);
  });

  it("has nothing to show for a log that holds no visible text", () => {
    const options = { check: "build", maxBytes: 100, locate: () => [] };
    assert.equal(failureLogText(`\r\n ${ESC}[0m\n`, options), null);
  });
});

describe("plainLogText", () => {
  it("does not let an unfinished sequence swallow the lines after it", () => {
    assert.equal(plainLogText(`a${ESC}]0;never ended\nerror: boom`), "a\nerror: boom");
  });
});
