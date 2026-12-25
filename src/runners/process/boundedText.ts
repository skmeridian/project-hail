/**
 * Keeps the tail of a stream of lines within a character budget.
 *
 * The end of an agent's output is what explains how it ended, so when the
 * budget is exceeded the oldest lines go first. Memory stays bounded however
 * much the child prints.
 */
export class BoundedText {
  private readonly maxChars: number;
  private lines: string[] = [];
  private chars = 0;
  private dropped = false;

  constructor(maxChars: number) {
    this.maxChars = Math.max(0, maxChars);
  }

  /** Adds one line (without its ending). */
  push(line: string): void {
    this.lines.push(line);
    this.chars += line.length + 1;
    while (this.chars > this.maxChars && this.lines.length > 1) {
      const first = this.lines.shift();
      this.chars -= (first?.length ?? 0) + 1;
      this.dropped = true;
    }
  }

  /** True when older lines were dropped. */
  get truncated(): boolean {
    return this.dropped;
  }

  /** The kept lines joined with `\n`, cut to the budget. */
  text(): string {
    const joined = this.lines.join("\n");
    return joined.length > this.maxChars ? joined.slice(joined.length - this.maxChars) : joined;
  }
}
