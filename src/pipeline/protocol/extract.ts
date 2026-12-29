import { storable } from "../../util/storable.js";
import { RESULT_BEGIN, RESULT_END } from "../types.js";
import type { ParsedResult } from "../types.js";

/** Options for {@link extractResultBlock}. */
export interface ExtractOptions {
  /**
   * The per-run token the prompt asked the agent to repeat on both marker
   * lines. Mandatory: only marker lines carrying exactly this token count,
   * so a block that sits in the reviewed material and is echoed by the agent
   * is ordinary text, not a result. There is no way to read a block without
   * one.
   */
  readonly nonce: string;
  /** Largest accepted block body in UTF-16 code units. Defaults to {@link MAX_RESULT_CHARS}. */
  readonly maxChars?: number;
}

/** Default cap on the size of a result block body. A larger block is invalid, not truncated. */
export const MAX_RESULT_CHARS = 262_144;

/** Fewest characters a nonce may have. A shorter token could be guessed by text quoted into the prompt. */
export const MIN_NONCE_CHARS = 16;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/u;
const FENCE_RE = /^(`{3,}|~{3,})[A-Za-z0-9_-]*$/u;

/**
 * True when `nonce` can be used on a marker line: 16 to 64 ASCII letters,
 * digits, `_` or `-`. The narrow alphabet keeps a marker line unambiguous,
 * and the minimum length ({@link MIN_NONCE_CHARS}) keeps it from being
 * guessed: a one-character nonce is one of 64 values, which planted text
 * can simply enumerate.
 */
export function isValidNonce(nonce: string): boolean {
  return NONCE_RE.test(nonce);
}

/** The exact line that opens a result block: the marker and the run's nonce. */
export function beginLine(nonce: string): string {
  return `${RESULT_BEGIN} ${assertNonce(nonce)}`;
}

/** The exact line that closes a result block: the marker and the run's nonce. */
export function endLine(nonce: string): string {
  return `${RESULT_END} ${assertNonce(nonce)}`;
}

function assertNonce(nonce: string): string {
  // The type says string; a caller without types must not get a block with no nonce.
  if (typeof nonce !== "string" || !isValidNonce(nonce)) {
    throw new TypeError("invalid result nonce: expected 16 to 64 letters, digits, `_` or `-`");
  }
  return nonce;
}

function fail(why: "missing" | "multiple" | "invalid", detail: string): ParsedResult<never> {
  return { ok: false, why, detail };
}

/** Drops one code fence wrapped around the body, which many models add around JSON. */
function unfence(lines: readonly string[]): readonly string[] {
  const first = lines.findIndex((line) => line.trim() !== "");
  const last = lines.findLastIndex((line) => line.trim() !== "");
  if (first === -1 || last <= first) return lines;
  const open = FENCE_RE.exec((lines[first] ?? "").trim())?.[1];
  const close = (lines[last] ?? "").trim();
  if (open === undefined || close !== open) return lines;
  return lines.slice(first + 1, last);
}

/**
 * Finds the one structured result block in an agent's final answer and
 * returns its JSON value, unvalidated.
 *
 * Invariant: a result exists only when the answer holds exactly one block,
 * opened and closed by marker lines that stand alone on their line and carry
 * this run's nonce, whose body is one JSON object. A block with bare marker
 * lines, or with another nonce, is ordinary text. No block, several blocks, an unclosed block, a
 * body that is not a JSON object or an oversized body is not a result, and
 * nothing is ever repaired or guessed. Prose around the block is ignored.
 * Accepts `\n`, `\r\n` and `\r` line endings.
 *
 * The failure detail never quotes the agent's text, so it is safe to log and
 * to send back in a repair turn.
 *
 * @throws {TypeError} if `options.nonce` is missing or not a valid nonce.
 */
export function extractResultBlock(text: string, options: ExtractOptions): ParsedResult<unknown> {
  const begin = beginLine(options.nonce);
  const end = endLine(options.nonce);
  const maxChars = options.maxChars ?? MAX_RESULT_CHARS;
  const lines = text.split(/\r\n|\r|\n/u);
  const begins: number[] = [];
  const ends: number[] = [];
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === begin) begins.push(index);
    else if (trimmed === end) ends.push(index);
  });

  const start = begins[0];
  if (start === undefined) {
    return fail(
      "missing",
      ends.length > 0
        ? `found the closing line but no "${begin}" line`
        : `no "${begin}" line in the answer`,
    );
  }
  if (begins.length > 1) {
    return fail(
      "multiple",
      `found ${String(begins.length)} "${begin}" lines; expected exactly one`,
    );
  }
  const stop = ends[0];
  if (stop === undefined) return fail("invalid", `the block is not closed by a "${end}" line`);
  if (ends.length > 1) {
    return fail("multiple", `found ${String(ends.length)} "${end}" lines; expected exactly one`);
  }
  if (stop < start) return fail("invalid", `the "${end}" line comes before the "${begin}" line`);

  const body = unfence(lines.slice(start + 1, stop))
    .join("\n")
    .trim();
  if (body === "") return fail("invalid", "the block is empty");
  if (body.length > maxChars) {
    return fail("invalid", `the block is larger than ${String(maxChars)} characters`);
  }
  let value: unknown;
  try {
    // An escape in the JSON may name a character that no database stores.
    value = JSON.parse(body, (_, part: unknown) =>
      typeof part === "string" ? storable(part) : part,
    );
  } catch {
    return fail("invalid", "the block is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail("invalid", "the block must hold one JSON object");
  }
  return { ok: true, value };
}
