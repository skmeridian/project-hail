import { redact } from "../../util/redact.js";
import type { AgentEvent } from "../types.js";

/** Where transcript text goes. Appends are synchronous so a crash loses nothing already written. */
export interface TranscriptSink {
  append(text: string): void;
}

/** Options of {@link Transcript}. */
export interface TranscriptOptions {
  readonly sink: TranscriptSink;
  readonly now: () => Date;
  /** Facts for the first line (runner, role, model…). Values are redacted like everything else. */
  readonly header: Readonly<Record<string, string | null | undefined>>;
  /** Upper bound on the transcript's size. Past it, one notice is written and further lines are dropped. */
  readonly maxBytes?: number;
}

/** Default size cap of one transcript. */
export const DEFAULT_TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
const TEXT_LIMIT = 2_000;
const DETAIL_LIMIT = 500;
/** Room kept for the limit notice and the closing line. */
const RESERVE_BYTES = 512;

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/u;

/**
 * Redacts a stream line by line. Besides the per-line shapes it remembers
 * being inside a private key block, so a key printed over many lines is
 * removed from its first line to its last.
 */
export class LineRedactor {
  private insideKey = false;

  /** Returns the line with every secret replaced. */
  redact(line: string): string {
    if (this.insideKey) {
      if (KEY_END.test(line)) this.insideKey = false;
      return "[REDACTED:private-key]";
    }
    if (KEY_BEGIN.test(line) && !KEY_END.test(line)) this.insideKey = true;
    return redact(line);
  }
}

/** Shortens text for a log line, after redaction, saying how much was cut. */
export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)} …(+${String(text.length - limit)} chars)`;
}

function inline(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "[unprintable]";
  }
}

/**
 * The human-readable record of one agent run: one timestamped line per event.
 *
 * Invariants: every line is redacted before it is clipped (a clip could cut a
 * secret's shape and hide it from the detector); the file never grows past
 * its cap; and a transcript that cannot be written never fails the run.
 */
export class Transcript {
  private readonly sink: TranscriptSink;
  private readonly now: () => Date;
  private readonly maxBytes: number;
  private readonly redactor = new LineRedactor();
  private written = 0;
  private full = false;
  private broken = false;

  constructor(options: TranscriptOptions) {
    this.sink = options.sink;
    this.now = options.now;
    this.maxBytes = options.maxBytes ?? DEFAULT_TRANSCRIPT_MAX_BYTES;
    const facts = Object.entries(options.header)
      .filter(([, value]) => value !== null && value !== undefined && value !== "")
      .map(([name, value]) => `${name}=${redact(String(value))}`);
    this.write(`# hail transcript ${facts.join(" ")}`.trimEnd(), true);
  }

  /** True once the size cap was reached and lines are being dropped. */
  get truncated(): boolean {
    return this.full;
  }

  /** Writes one line under a tag. Line breaks inside the text are shown as `\n`. */
  line(tag: string, text: string, limit: number = TEXT_LIMIT): void {
    const safe = text
      .split(/\r?\n/u)
      .map((part) => this.redactor.redact(part))
      .join("\\n");
    this.write(`${tag.padEnd(11)} ${clip(safe, limit)}`.trimEnd(), false);
  }

  /** Writes one agent event. */
  event(event: AgentEvent): void {
    switch (event.kind) {
      case "init":
        this.line("init", `model=${event.model ?? "unknown"}`);
        break;
      case "text":
        this.line("say", event.text);
        break;
      case "thinking":
        this.line("think", event.text);
        break;
      case "tool":
        this.line("tool", `${event.name} ${inline(event.input)}`, DETAIL_LIMIT);
        break;
      case "tool-result":
        this.line(
          "tool-result",
          `ok=${String(event.ok ?? "unknown")} ${inline(event.output)}`,
          DETAIL_LIMIT,
        );
        break;
      case "usage":
        this.line(
          "usage",
          `in=${String(event.inputTokens ?? "?")} out=${String(event.outputTokens ?? "?")}` +
            (event.costUsd === undefined ? "" : ` cost_usd=${String(event.costUsd)}`) +
            (event.turns === undefined ? "" : ` turns=${String(event.turns)}`),
        );
        break;
      case "final":
        this.line("final", `error=${String(event.isError ?? false)} ${event.text ?? ""}`);
        break;
      case "raw":
        this.line(event.stream, event.line);
        break;
    }
  }

  /** Writes the closing line. Always fits: room for it is reserved under the cap. */
  close(summary: string): void {
    this.write(`# end ${redact(summary)}`, true);
  }

  private write(body: string, reserved: boolean): void {
    if (this.broken) return;
    const text = `${this.now().toISOString()} ${body}\n`;
    const bytes = Buffer.byteLength(text, "utf8");
    if (!reserved) {
      if (this.full) return;
      if (this.written + bytes > this.maxBytes - RESERVE_BYTES) {
        this.full = true;
        this.append(
          `${this.now().toISOString()} # transcript limit of ${String(this.maxBytes)} bytes reached; later lines are not recorded\n`,
        );
        return;
      }
    }
    this.append(text);
  }

  private append(text: string): void {
    try {
      this.sink.append(text);
      this.written += Buffer.byteLength(text, "utf8");
    } catch {
      this.broken = true;
    }
  }
}
