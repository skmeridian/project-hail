/**
 * Turning the raw log of a failed check into text a prompt may carry: clean,
 * redact, trim, cut, in that order. Pure.
 */
import { findSecrets } from "../../util/redact.js";
import { startOfLastRun } from "../../util/textEnd.js";
import { DEFAULT_LOG_TRIM, trimFailureLog } from "./log.js";

/** Half-open range of UTF-16 offsets. */
export interface TextSpan {
  readonly start: number;
  readonly end: number;
}

/** Finds the credentials this process knows by value, also where white space splits them. */
export type SecretLocator = (text: string) => readonly TextSpan[];

/** Consecutive lines a secret of a known shape is looked for across. */
const WRAP_LINES = 5;
/** Joined lines shorter than this hold no secret of a known shape, and are not worth the search. */
const MIN_WRAPPED = 16;
const PLACEHOLDER = "[REDACTED:log-secret]";

/* eslint-disable no-control-regex */
// OSC, DCS, SOS, PM and APC strings end at BEL or ST, and never reach past their line.
const STRING_SEQUENCE =
  /(?:\u001b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\u0007\u001b\u009c\r\n]*(?:\u0007|\u001b\\|\u009c)?/gu;
const CONTROL_SEQUENCE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu;
const SHORT_ESCAPE = /\u001b[ -/]*[0-~]/gu;
// Every other control character but tab and line feed, and characters that show nothing.
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Cf}/gu;
/* eslint-enable no-control-regex */
/** GitHub Actions starts every log line with the time it was written. */
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/gmu;

/**
 * The text a person would read: no terminal codes, control or invisible
 * characters, no per-line timestamps, and `\n` as the only line break.
 *
 * Invariant: a value that a log shows unbroken is unbroken in the result, so
 * colour inside a credential cannot hide it from redaction.
 */
export function plainLogText(log: string): string {
  return log
    .replace(STRING_SEQUENCE, "")
    .replace(CONTROL_SEQUENCE, "")
    .replace(SHORT_ESCAPE, "")
    .replace(/\r\n?/gu, "\n")
    .replace(INVISIBLE, "")
    .replace(TIMESTAMP, "");
}

/** Secrets of a known shape that begin on one line and go on in the next ones. */
function wrappedSecrets(text: string): TextSpan[] {
  const lines: { readonly start: number; readonly text: string }[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const body = line.trimStart();
    lines.push({ start: offset + line.length - body.length, text: body.trimEnd() });
    offset += line.length + 1;
  }
  const spans: TextSpan[] = [];
  lines.forEach((first, index) => {
    const window = lines.slice(index, index + WRAP_LINES);
    const joined = window.map((line) => line.text).join("");
    if (joined.length < MIN_WRAPPED || joined.length === first.text.length) return;
    /** Where an offset of the joined text is in the original; `end` offsets belong to the line before. */
    const place = (at: number, end: boolean): number => {
      let left = at;
      for (const line of window) {
        if (left < line.text.length || (end && left === line.text.length)) return line.start + left;
        left -= line.text.length;
      }
      return text.length;
    };
    for (const found of findSecrets(joined)) {
      // Later lines have a window of their own; what one line holds is found without joining.
      if (found.start >= first.text.length || found.end <= first.text.length) continue;
      spans.push({ start: place(found.start, false), end: place(found.end, true) });
    }
  });
  return spans;
}

const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/u;
/** A whole line of base64, or a header line inside an old-style key block. */
const KEY_LINE = /^(?:[A-Za-z0-9+/]+={0,2}|(?:Proc-Type|DEK-Info): .*)$/u;

/** True for a line that is nothing but encoded data of the width key blocks have. */
function isEncodedLine(line: string): boolean {
  return (
    /^[A-Za-z0-9+/]{60,}={0,2}$/u.test(line) &&
    /[0-9]/u.test(line) &&
    /[a-z]/u.test(line) &&
    /[A-Z]/u.test(line)
  );
}

/**
 * What is left of a private key whose first line is missing: a log that was
 * cut while downloading can begin in the middle of one.
 *
 * Found are the lines above an `END ... PRIVATE KEY` line for as long as
 * they can belong to a key, and lines of encoded data wherever they stand,
 * together with a shorter last one below them.
 */
function keyRemains(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  /** Where the lines that could belong to a key began, or null outside of any. */
  let from: number | null = null;
  let encoded = false;
  let offset = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const start = offset + raw.indexOf(line);
    const end = start + line.length;
    offset += raw.length + 1;
    const close = KEY_END.exec(line);
    if (close !== null) {
      // On the line itself, what stands directly before the marker belongs to the key as well.
      const run = startOfLastRun(line.slice(0, close.index), /[A-Za-z0-9+/=\\]/u);
      const first = run === 0 && from !== null ? from : start + run;
      spans.push({ start: first, end: start + close.index + close[0].length });
    } else if (KEY_LINE.test(line)) {
      from ??= start;
      const here = isEncodedLine(line);
      if (here || (encoded && (line.length >= 16 || line.endsWith("=")))) {
        spans.push({ start, end });
      }
      encoded = here;
      continue;
    } else if (line === "" && from !== null) {
      continue;
    }
    from = null;
    encoded = false;
  }
  return spans;
}

/**
 * Removes credentials from a cleaned log: those known by value, and those
 * recognised by shape, also where line breaks split them or where the log
 * begins in the middle of a private key.
 *
 * Shapes can miss a credential that has none and is not known to this
 * process. What is removed may take harmless text on the next line with it.
 */
export function redactLogText(text: string, locate: SecretLocator): string {
  const spans = [
    ...locate(text),
    ...findSecrets(text),
    ...wrappedSecrets(text),
    ...keyRemains(text),
  ].sort((a, b) => a.start - b.start);
  let out = "";
  let at = 0;
  for (const span of spans) {
    if (span.end <= at) continue;
    if (span.start >= at) out += text.slice(at, span.start) + PLACEHOLDER;
    at = span.end;
  }
  return out + text.slice(at);
}

/** The part of a multi-job log that belongs to the job with this name, or null when it names none or several. */
function jobSection(log: string, name: string): string | null {
  const lines = log.split("\n");
  const isHeader = (line: string): boolean => /^=== job .* \(\d+\) ===$/u.test(line);
  const isOurs = (line: string): boolean => isHeader(line) && line.startsWith(`=== job ${name} (`);
  const from = lines.findIndex(isOurs);
  if (from === -1 || lines.slice(from + 1).some(isOurs)) return null;
  const length = lines.slice(from + 1).findIndex(isHeader);
  return lines.slice(from, length === -1 ? undefined : from + 1 + length).join("\n");
}

const CUT = "\n[... cut ...]";

function hardCut(text: string, maxBytes: number): string {
  const room = Math.max(0, maxBytes - CUT.length);
  const kept = Buffer.from(text, "utf8").subarray(0, room).toString("utf8");
  return (kept.slice(0, startOfLastRun(kept, /\uFFFD/u)) + CUT).slice(0, Math.max(0, maxBytes));
}

/** What the log of a failed check says. Untrusted text, with credentials removed. */
export interface FailureLog {
  /** The part to show; null when nothing is left to show. */
  readonly text: string | null;
  /**
   * The log of the check's own job as the runner wrote it, not trimmed. Null
   * when that part cannot be told apart from the logs of other jobs.
   */
  readonly job: string | null;
}

/**
 * The part of a failed check's log to hand to the fixer, and the whole log
 * of its job for rules that need to know which step a line belongs to.
 *
 * Invariants:
 * - Redaction comes before every cut, so no cut can leave half a credential
 *   that would no longer be recognised.
 * - `text` is at most `maxBytes` long in UTF-8, and says where it was cut.
 * - Both are still untrusted text: they belong in a quoted data block.
 */
export function readFailureLog(
  raw: string,
  options: { readonly check: string; readonly maxBytes: number; readonly locate: SecretLocator },
): FailureLog {
  const clean = redactLogText(plainLogText(raw), options.locate);
  const own = jobSection(clean, options.check);
  return {
    text: trimmedTo(own ?? clean, options.maxBytes),
    // Without the header line, which Hail's own reader wrote.
    job: own === null ? null : own.split("\n").slice(1).join("\n"),
  };
}

/** {@link readFailureLog} for a caller that only shows the log. */
export function failureLogText(
  raw: string,
  options: { readonly check: string; readonly maxBytes: number; readonly locate: SecretLocator },
): string | null {
  return readFailureLog(raw, options).text;
}

function trimmedTo(section: string, maxBytes: number): string | null {
  if (section.trim() === "") return null;
  for (let maxLines = DEFAULT_LOG_TRIM.maxLines; ; maxLines = Math.floor(maxLines / 2)) {
    const { text } = trimFailureLog(section, { ...DEFAULT_LOG_TRIM, maxLines });
    if (Buffer.byteLength(text) <= maxBytes) return text;
    if (maxLines <= 2) return hardCut(text, maxBytes);
  }
}
