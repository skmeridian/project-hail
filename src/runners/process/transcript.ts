import { redact } from "../../util/redact.js";
import type { AgentEvent } from "../types.js";
import { OpenCalls } from "./openCalls.js";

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
  readonly maxBytes: number;
  /** Removes credentials known by value; the shapes of unknown ones are removed in any case. */
  readonly scrub: (text: string) => string;
}

const TEXT_LIMIT = 2_000;
const DETAIL_LIMIT = 500;
/** The most of the closing line's own text, in characters. */
const CLOSING_LIMIT = 400;
/** Room kept for the limit notice, a tool call that is still open and the closing line. */
const RESERVE_BYTES = 4_096;
/** No private key has more lines. Text that only mentions the first line of one must not hide the rest of a run. */
const MAX_KEY_LINES = 200;

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/u;

/**
 * Redacts a stream line by line. Besides the per-line shapes it remembers
 * being inside a private key block, so a key printed over many lines is
 * removed from its first line to its last.
 */
export class LineRedactor {
  /** Lines of a key block still to be hidden; zero outside one. */
  private keyLines = 0;

  /** Returns the line with every secret replaced. */
  redact(line: string): string {
    if (this.keyLines > 0) {
      this.keyLines = KEY_END.test(line) ? 0 : this.keyLines - 1;
      return "[REDACTED:private-key]";
    }
    if (KEY_BEGIN.test(line) && !KEY_END.test(line)) this.keyLines = MAX_KEY_LINES;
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

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** Characters that could steer a terminal or reorder a line: a log is read with `cat` and `tail`. */
const CONTROL = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
const visible = (character: string): string =>
  character === "\t"
    ? character
    : `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`;

/** Text as one printable line without secrets. */
function oneLine(text: string, redactor: LineRedactor): string {
  return text
    .split(/\r?\n/u)
    .map((part) => redactor.redact(part).replace(CONTROL, visible))
    .join("\\n");
}

/**
 * The human-readable record of one agent run: one timestamped line per event.
 *
 * Invariants: every line is redacted before it is clipped (a clip could cut a
 * secret's shape and hide it from the detector); no control character of the
 * agent's text reaches the file; the file never grows past
 * its cap; and a transcript that cannot be written never fails the run. Lines
 * that could not be written are dropped and counted, and the log goes on, with
 * the count, as soon as writing works again.
 */
export class Transcript {
  private readonly sink: TranscriptSink;
  private readonly now: () => Date;
  private readonly maxBytes: number;
  private readonly scrub: (text: string) => string;
  private readonly redactor = new LineRedactor();
  private written = 0;
  private full = false;
  /** The first line, until it is in the file: a file without it is not taken for a log. */
  private header = "";
  /** Lines lost since the last one that could be written. */
  private lost = 0;
  private readonly openCalls = new OpenCalls();

  constructor(options: TranscriptOptions) {
    this.sink = options.sink;
    this.now = options.now;
    this.maxBytes = options.maxBytes;
    this.scrub = options.scrub;
    const facts = Object.entries(options.header)
      .filter(([, value]) => value !== null && value !== undefined && value !== "")
      .map(([name, value]) => `${name}=${oneLine(this.scrub(String(value)), new LineRedactor())}`);
    this.header = `${this.now().toISOString()} ${`# hail transcript ${facts.join(" ")}`.trimEnd()}\n`;
    this.append("");
  }

  /** True once the size cap was reached and lines are being dropped. */
  get truncated(): boolean {
    return this.full;
  }

  /** Writes one line under a tag. Line breaks inside the text are shown as `\n`. */
  line(tag: string, text: string, limit: number = TEXT_LIMIT): void {
    this.record(this.now(), tag, text, limit);
  }

  /** Writes one agent event. */
  event(event: AgentEvent): void {
    const at = this.now();
    const ended = this.openCalls.observe(event, at);
    const line = (tag: string, text: string, limit?: number): void =>
      this.record(at, tag, text, limit);
    switch (event.kind) {
      case "init":
        line("init", `model=${event.model ?? "unknown"}`);
        break;
      case "text":
        line("say", event.text);
        break;
      case "thinking":
        line("think", event.text);
        break;
      case "tool":
        line("tool", `${event.name} ${inline(event.input)}`, DETAIL_LIMIT);
        break;
      case "tool-result": {
        const named = event.name === undefined ? "" : `${event.name} `;
        const what =
          ended === undefined
            ? named
            : `${ended.name} after=${seconds(at.getTime() - ended.since)} `;
        const exit = event.exitCode === undefined ? "" : `exit=${String(event.exitCode)} `;
        const output = inline(event.output);
        const bytes =
          event.output === undefined ? "" : `bytes=${String(Buffer.byteLength(output))} `;
        line(
          "tool-result",
          `${what}ok=${String(event.ok ?? "unknown")} ${exit}${bytes}${output}`,
          DETAIL_LIMIT,
        );
        break;
      }
      case "usage":
        line(
          "usage",
          `in=${String(event.inputTokens ?? "?")} out=${String(event.outputTokens ?? "?")}` +
            (event.cachedInputTokens === undefined
              ? ""
              : ` cached=${String(event.cachedInputTokens)}`) +
            (event.costUsd === undefined ? "" : ` cost_usd=${String(event.costUsd)}`) +
            (event.turns === undefined ? "" : ` turns=${String(event.turns)}`),
        );
        break;
      case "final":
        line("final", `error=${String(event.isError ?? false)} ${event.text ?? ""}`);
        break;
      case "raw":
        line(event.stream, event.line);
        break;
    }
  }

  /**
   * Writes the closing line. Always fits: room for it is reserved under the
   * cap. A tool call that never ended is named first, because that is what a
   * silent run was waiting for.
   */
  close(summary: string): void {
    // A redactor of its own: a key block that never ended must not hide how the run ended.
    const safe = (text: string): string =>
      clip(oneLine(this.scrub(text), new LineRedactor()), CLOSING_LIMIT);
    const waiting = this.openCalls.oldest;
    if (waiting !== undefined) {
      const after = seconds(this.now().getTime() - waiting.since);
      const call = safe(`${waiting.name} ${inline(waiting.input)}`);
      this.write(`still-open  after=${after} ${call}`.trimEnd(), true);
    }
    this.write(`# end ${safe(summary)}`, true);
  }

  private record(at: Date, tag: string, text: string, limit: number = TEXT_LIMIT): void {
    this.write(
      `${tag.padEnd(11)} ${clip(oneLine(this.scrub(text), this.redactor), limit)}`.trimEnd(),
      false,
      at,
    );
  }

  private write(body: string, reserved: boolean, at: Date = this.now()): void {
    const text = `${at.toISOString()} ${body}\n`;
    const bytes = Buffer.byteLength(text, "utf8");
    if (!reserved) {
      if (this.full) return;
      if (this.written + bytes > this.maxBytes - RESERVE_BYTES) {
        this.full = true;
        this.append(
          `${at.toISOString()} # transcript limit of ${String(this.maxBytes)} bytes reached; later lines are not recorded\n`,
        );
        return;
      }
    }
    this.append(text);
  }

  private append(line: string): void {
    // A write that failed half way leaves half a line, so what follows a gap starts on a new one.
    const gap =
      this.lost === 0
        ? ""
        : `${this.header === "" ? "\n" : ""}${this.now().toISOString()} # lines missing here because they could not be written: ${String(this.lost)}\n`;
    const text = `${this.header}${gap}${line}`;
    try {
      this.sink.append(text);
      this.written += Buffer.byteLength(text, "utf8");
      this.header = "";
      this.lost = 0;
    } catch {
      if (line !== "") this.lost += 1;
    }
  }
}
