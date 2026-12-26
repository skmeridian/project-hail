import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LineRedactor, Transcript, clip } from "../../../src/runners/process/transcript.js";

function open(maxBytes?: number) {
  const chunks: string[] = [];
  let at = Date.parse("2026-01-01T00:00:00.000Z");
  const transcript = new Transcript({
    sink: { append: (text) => void chunks.push(text) },
    now: () => new Date((at += 1_000)),
    header: { runner: "widget-cli", role: "review", model: null },
    maxBytes: maxBytes ?? 1024 ** 2,
    scrub: (text) => text,
  });
  return { transcript, lines: () => chunks.join("").split("\n").slice(0, -1), chunks };
}

// Assembled at run time so no credential-shaped literal sits in the repository.
const FAKE_TOKEN = ["gh", "p_", "0123456789abcdefghij0123456789abcdef"].join("");
const KEY_BEGIN = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
const KEY_END = ["-----END ", "PRIVATE KEY-----"].join("");

describe("Transcript", () => {
  it("writes a header, one timestamped line per event, and a closing line", () => {
    const { transcript, lines } = open();
    transcript.event({ kind: "init", model: "widget-large" });
    transcript.event({ kind: "text", text: "Looking at the diff.\nTwo files changed." });
    transcript.event({ kind: "tool", name: "read", input: { path: "src/a.ts" } });
    transcript.event({ kind: "tool-result", ok: true, exitCode: 0, output: "42 lines" });
    transcript.event({ kind: "usage", inputTokens: 10, outputTokens: 5, turns: 2 });
    transcript.event({ kind: "raw", stream: "stderr", line: "warning" });
    transcript.event({ kind: "final", text: "done" });
    transcript.close("ok=true");
    assert.deepEqual(lines(), [
      "2026-01-01T00:00:01.000Z # hail transcript runner=widget-cli role=review",
      "2026-01-01T00:00:02.000Z init        model=widget-large",
      "2026-01-01T00:00:03.000Z say         Looking at the diff.\\nTwo files changed.",
      '2026-01-01T00:00:04.000Z tool        read {"path":"src/a.ts"}',
      "2026-01-01T00:00:05.000Z tool-result read after=1.0s ok=true exit=0 bytes=8 42 lines",
      "2026-01-01T00:00:06.000Z usage       in=10 out=5 turns=2",
      "2026-01-01T00:00:07.000Z stderr      warning",
      "2026-01-01T00:00:08.000Z final       error=false done",
      "2026-01-01T00:00:09.000Z # end ok=true",
    ]);
  });

  it("redacts secrets, before clipping", () => {
    const { transcript, chunks } = open();
    transcript.line("stdout", `token ${FAKE_TOKEN} seen`);
    transcript.line("stdout", `${"x".repeat(1_990)}${FAKE_TOKEN}`);
    transcript.event({ kind: "tool", name: "run", input: { env: `TOKEN=${FAKE_TOKEN}` } });
    const text = chunks.join("");
    assert.ok(!text.includes(FAKE_TOKEN.slice(0, 12)), "no part of the token survives a clip");
    assert.match(text, /\[REDACTED:token\] seen/u);
  });

  it("redacts a private key printed over several lines", () => {
    const { transcript, chunks } = open();
    for (const line of [
      "before",
      KEY_BEGIN,
      "MIIEvQIBADANBgkq",
      "hkiG9w0BAQEFAASC",
      KEY_END,
      "after",
    ]) {
      transcript.line("stdout", line);
    }
    const text = chunks.join("");
    assert.ok(!text.includes("MIIEvQ") && !text.includes("hkiG9w"));
    assert.match(text, /before/u);
    assert.match(text, /after/u);
  });

  it("stops at its size cap with one notice, and still writes the closing line", () => {
    const { transcript, lines, chunks } = open(8_000);
    for (let i = 0; i < 400; i += 1)
      transcript.line("stdout", `line ${String(i)} ${"y".repeat(40)}`);
    transcript.close("ok=false");
    const all = lines();
    assert.equal(transcript.truncated, true);
    assert.equal(all.filter((line) => line.includes("transcript limit")).length, 1);
    assert.match(all.at(-1) ?? "", /# end ok=false$/u);
    assert.ok(Buffer.byteLength(chunks.join(""), "utf8") <= 8_000);
  });

  it("pairs each tool call with its end, and names the one that was still open", () => {
    const { transcript, lines } = open();
    transcript.event({ kind: "tool", id: "a", name: "read", input: "x" });
    transcript.event({ kind: "tool", id: "b", name: "bash", input: "npm test" });
    transcript.event({ kind: "tool-result", id: "a", ok: true });
    transcript.close("ok=false");
    const all = lines();
    assert.match(all[3] ?? "", /tool-result read after=\d+\.0s ok=true$/u);
    assert.match(all[4] ?? "", /still-open {2}after=\d+\.0s bash npm test$/u);
    assert.match(all[5] ?? "", /# end ok=false$/u);
  });

  it("lets no control character of the agent reach the file", () => {
    const { transcript, chunks } = open();
    transcript.event({ kind: "text", text: "a\u001b[2Jb\rc\u009bd\u202ee" });
    transcript.close("detail=\u001b]0;title\u0007\nforged line");
    const text = chunks.join("");
    assert.doesNotMatch(text, /[^\P{C}\n]/u);
    assert.match(text, /a\\u001b\[2Jb\\u000dc\\u009bd\\u202ee/u);
    assert.equal(text.split("\n").length, 4, "header, text, end");
  });

  it("names a tool that was reported only when it had ended", () => {
    const { transcript, lines } = open();
    transcript.event({ kind: "tool-result", id: "a", name: "view_image" });
    assert.match(lines().at(-1) ?? "", /tool-result view_image ok=unknown$/u);
  });

  it("says how the run ended although a key block never did", () => {
    const { transcript, lines } = open();
    transcript.line("stdout", KEY_BEGIN);
    transcript.close("ok=false ended=silent");
    assert.match(lines().at(-1) ?? "", /# end ok=false ended=silent$/u);
  });

  it("never throws when writing fails, and goes on with the header and the count when it works again", () => {
    const written: string[] = [];
    let full = true;
    const append = (text: string): void => {
      if (full) throw new Error("disk full");
      written.push(text);
    };
    const options = { now: () => new Date(0), header: {}, maxBytes: 10_000 };
    const transcript = new Transcript({ ...options, sink: { append }, scrub: (text) => text });
    transcript.line("stdout", "one");
    transcript.line("stdout", "two");
    assert.deepEqual(written, []);
    full = false;
    transcript.line("stdout", "three");
    full = true;
    transcript.line("stdout", "four");
    full = false;
    transcript.close("ok=true");
    const T0 = "1970-01-01T00:00:00.000Z";
    assert.deepEqual(written, [
      `${T0} # hail transcript\n${T0} # lines missing here because they could not be written: 2\n${T0} stdout      three\n`,
      `\n${T0} # lines missing here because they could not be written: 1\n${T0} # end ok=true\n`,
    ]);
  });
});

describe("LineRedactor and clip", () => {
  it("resumes normal output after the key block ends", () => {
    const redactor = new LineRedactor();
    assert.equal(redactor.redact(KEY_BEGIN), "[REDACTED:private-key]");
    assert.equal(redactor.redact("AAAA"), "[REDACTED:private-key]");
    assert.equal(redactor.redact(KEY_END), "[REDACTED:private-key]");
    assert.equal(redactor.redact("plain"), "plain");
  });

  it("does not hide the rest of a run behind text that only mentions a key", () => {
    const redactor = new LineRedactor();
    redactor.redact(KEY_BEGIN);
    for (let line = 0; line < 200; line += 1) redactor.redact("AAAA");
    assert.equal(redactor.redact("plain"), "plain");
  });

  it("says how much it cut", () => {
    assert.equal(clip("abcdef", 4), "abcd …(+2 chars)");
    assert.equal(clip("abcd", 4), "abcd");
  });
});
