/** One server-sent event. `event` is empty when the stream did not name it. */
export interface SseEvent {
  readonly event: string;
  readonly data: string;
}

/**
 * Incremental parser for a server-sent event stream. Feed it text in any
 * chunking; it returns the events completed so far.
 *
 * It accepts LF, CRLF and bare CR line endings, including a CRLF split across
 * two chunks, joins multi-line `data` with a newline, and ignores comment
 * lines and fields it does not know. An event with no `data` line is dropped,
 * as the specification requires.
 */
export class SseParser {
  private buffer = "";
  private event = "";
  private data: string[] = [];
  /** True when the previous chunk ended in CR, so a leading LF belongs to that line ending. */
  private pendingCr = false;

  /** Consumes one chunk and returns every event it completed. */
  push(chunk: string): SseEvent[] {
    let text = chunk;
    if (text === "") return [];
    if (this.pendingCr && text.startsWith("\n")) text = text.slice(1);
    this.pendingCr = text.endsWith("\r");
    this.buffer += text;

    const events: SseEvent[] = [];
    let start = 0;
    for (;;) {
      const end = nextLineEnd(this.buffer, start);
      if (end === undefined) break;
      const done = this.line(this.buffer.slice(start, end.at));
      if (done !== undefined) events.push(done);
      start = end.next;
    }
    this.buffer = this.buffer.slice(start);
    return events;
  }

  /** Call at end of stream. Returns the last event when the stream ended without a blank line. */
  finish(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer !== "") {
      const done = this.line(this.buffer);
      if (done !== undefined) events.push(done);
      this.buffer = "";
    }
    const last = this.dispatch();
    if (last !== undefined) events.push(last);
    return events;
  }

  private line(line: string): SseEvent | undefined {
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const name = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (name === "event") this.event = value;
    else if (name === "data") this.data.push(value);
    return undefined;
  }

  private dispatch(): SseEvent | undefined {
    const event = this.event;
    const data = this.data;
    this.event = "";
    this.data = [];
    return data.length === 0 ? undefined : { event, data: data.join("\n") };
  }
}

/**
 * Finds the next complete line ending at or after `from`. A CR that is the
 * last character of the buffer counts as a line ending at once; if an LF
 * follows in the next chunk, the parser's `pendingCr` flag swallows it.
 */
function nextLineEnd(text: string, from: number): { at: number; next: number } | undefined {
  for (let i = from; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 10) return { at: i, next: i + 1 };
    if (ch === 13) return { at: i, next: text.charCodeAt(i + 1) === 10 ? i + 2 : i + 1 };
  }
  return undefined;
}

/**
 * Reads a response body as server-sent events. Decoding is streaming, so a
 * multi-byte character split across two network chunks is still read
 * correctly. `onChunk` fires for every chunk received, including keep-alive
 * comments, and is what feeds the idle watchdog.
 */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
  onChunk?: () => void,
): AsyncGenerator<SseEvent, void, undefined> {
  const parser = new SseParser();
  const decoder = new TextDecoder("utf-8");
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk?.();
      yield* parser.push(decoder.decode(value, { stream: true }));
    }
    yield* parser.push(decoder.decode());
    yield* parser.finish();
  } finally {
    // Releases the connection when the consumer stops early or an error unwinds.
    await reader.cancel().catch(() => undefined);
  }
}
