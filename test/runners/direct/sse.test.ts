import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readSse, SseParser } from "../../../src/runners/direct/sse.js";
import type { SseEvent } from "../../../src/runners/direct/sse.js";

function feed(chunks: readonly string[]): SseEvent[] {
  const parser = new SseParser();
  const events = chunks.flatMap((chunk) => parser.push(chunk));
  return [...events, ...parser.finish()];
}

async function collect(chunks: readonly Uint8Array[], onChunk?: () => void): Promise<SseEvent[]> {
  const queue = [...chunks];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = queue.shift();
      if (next === undefined) controller.close();
      else controller.enqueue(next);
    },
  });
  const events: SseEvent[] = [];
  for await (const event of readSse(body, onChunk)) events.push(event);
  return events;
}

describe("SseParser", () => {
  it("reads named and data-only events", () => {
    assert.deepEqual(feed(["event: ping\ndata: {}\n\ndata: one\n\n"]), [
      { event: "ping", data: "{}" },
      { event: "", data: "one" },
    ]);
  });

  it("accepts CRLF and bare CR line endings", () => {
    assert.deepEqual(feed(["event: a\r\ndata: 1\r\n\r\n"]), [{ event: "a", data: "1" }]);
    assert.deepEqual(feed(["event: b\rdata: 2\r\r"]), [{ event: "b", data: "2" }]);
  });

  it("gives the same events whatever the chunking, including a CRLF split in two", () => {
    const whole = "event: a\r\ndata: first\r\n\r\nevent: b\r\ndata: second\r\n\r\n";
    const expected = feed([whole]);
    assert.equal(expected.length, 2);
    for (let cut = 1; cut < whole.length; cut += 1) {
      assert.deepEqual(feed([whole.slice(0, cut), whole.slice(cut)]), expected, `cut at ${cut}`);
    }
    assert.deepEqual(feed([...whole]), expected);
  });

  it("joins multi-line data, strips one leading space, and ignores comments and unknown fields", () => {
    assert.deepEqual(feed([": keep-alive\nid: 7\nretry: 5\ndata: a\ndata:  b\ndata:c\n\n"]), [
      { event: "", data: "a\n b\nc" },
    ]);
  });

  it("drops an event that has no data and does not leak its name into the next one", () => {
    assert.deepEqual(feed(["event: lonely\n\ndata: x\n\n"]), [{ event: "", data: "x" }]);
  });

  it("returns the last event when the stream ends without a blank line", () => {
    assert.deepEqual(feed(["data: tail"]), [{ event: "", data: "tail" }]);
  });
});

describe("readSse", () => {
  it("decodes a multi-byte character split across two network chunks", async () => {
    const bytes = new TextEncoder().encode("data: caf\u00e9 \u2713\n\n");
    const cut = bytes.indexOf(0xc3) + 1;
    const events = await collect([bytes.slice(0, cut), bytes.slice(cut)]);
    assert.deepEqual(events, [{ event: "", data: "caf\u00e9 \u2713" }]);
  });

  it("reports every chunk as activity, including keep-alive comments", async () => {
    let seen = 0;
    const encode = (text: string) => new TextEncoder().encode(text);
    const events = await collect([encode(": ping\n\n"), encode("data: 1\n\n")], () => {
      seen += 1;
    });
    assert.equal(seen, 2);
    assert.equal(events.length, 1);
  });
});
