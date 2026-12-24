/** Longest line delivered whole. A longer run of text without a newline is cut into pieces of this size. */
export const DEFAULT_MAX_LINE_CHARS = 1024 * 1024;

/**
 * Turns a stream of text chunks into complete lines.
 *
 * Invariants: a line is delivered without its ending, whether that was `\n`
 * or `\r\n`, even when the two characters arrive in different chunks; memory
 * is bounded, because text that never contains a newline is cut every
 * `maxLineChars` characters instead of growing without limit.
 */
export class LineSplitter {
  private pending = "";
  private readonly onLine: (line: string) => void;
  private readonly maxLineChars: number;

  constructor(onLine: (line: string) => void, maxLineChars: number = DEFAULT_MAX_LINE_CHARS) {
    this.onLine = onLine;
    this.maxLineChars = Math.max(1, maxLineChars);
  }

  /** Adds a chunk and delivers every line it completes. */
  push(chunk: string): void {
    let text = this.pending + chunk;
    let from = 0;
    for (;;) {
      const at = text.indexOf("\n", from);
      if (at === -1) break;
      this.emit(text.slice(from, at));
      from = at + 1;
    }
    text = text.slice(from);
    // Keep a trailing "\r" back: its "\n" may be the first character of the next chunk.
    while (text.length > this.maxLineChars) {
      this.onLine(text.slice(0, this.maxLineChars));
      text = text.slice(this.maxLineChars);
    }
    this.pending = text;
  }

  /** Delivers a final line that had no ending. Call once, when the stream is over. */
  flush(): void {
    if (this.pending === "") return;
    const rest = this.pending;
    this.pending = "";
    this.emit(rest);
  }

  private emit(line: string): void {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (text.length <= this.maxLineChars) {
      this.onLine(text);
      return;
    }
    for (let at = 0; at < text.length; at += this.maxLineChars) {
      this.onLine(text.slice(at, at + this.maxLineChars));
    }
  }
}
