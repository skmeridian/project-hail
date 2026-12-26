import { defangMarkers } from "../util/markers.js";
import { quoteUntrusted } from "../util/quote.js";
import { findSecrets, redact } from "../util/redact.js";
import type { SecretKind } from "../util/redact.js";
import { defangTags } from "../util/tags.js";

/** Where a text the host is about to post came from. */
export type TextOrigin =
  /** Written by the host from its own templates and trusted fields. */
  | "host"
  /** Model output or any other untrusted text: additionally defanged. */
  | "untrusted";

/** Options for {@link guardOutbound}. */
export interface OutboundOptions {
  readonly origin: TextOrigin;
  /** Longest text posted, in UTF-16 code units. Longer text is cut and says so. */
  readonly maxChars: number;
  /** Every command tag in force, so untrusted text cannot issue one. */
  readonly commandTags: readonly string[];
}

/** Default cap for one posted comment. Forges accept more; a longer comment is rarely read. */
export const DEFAULT_MAX_COMMENT_CHARS = 30_000;

/** A text that is safe to post, and what was done to make it so. */
export interface GuardedText {
  readonly text: string;
  /** Kinds of secrets that were redacted, without their values. Empty when none. */
  readonly redacted: readonly SecretKind[];
  readonly truncated: boolean;
}

const ZERO_WIDTH_SPACE = "\u200B";
const FENCE = /^[ \t]*(`{3,}|~{3,})/u;

/**
 * Breaks mentions so posting the text notifies nobody, in every form a code
 * host reads: `@name`, `@{id}` (Bitbucket), `@<id>` and the
 * `data-vss-mention` attribute (Azure DevOps).
 */
function defangMentions(text: string): string {
  return text
    .replace(/@(?=[A-Za-z0-9_{<-])/gu, `@${ZERO_WIDTH_SPACE}`)
    .replace(/data-(?=vss-mention)/giu, `$&${ZERO_WIDTH_SPACE}`);
}

/**
 * Breaks a line that opens with a slash command (`/helper review`), which
 * other programs on the code host obey, such as an external reviewer. A path
 * (`/usr/bin/x`) is left alone.
 */
function defangSlashCommands(text: string): string {
  return text.replace(/^([ \t>]*\/)(?=[A-Za-z][\w-]*(?:[ \t:]|$))/gmu, `$1${ZERO_WIDTH_SPACE}`);
}

/** The fence left open at the end of `text`, or null. */
function openFence(text: string): string | null {
  let fence: string | null = null;
  for (const line of text.split(/\r\n|\r|\n/u)) {
    const run = FENCE.exec(line)?.[1];
    if (run === undefined) continue;
    if (fence === null) fence = run;
    else if (run.startsWith(fence.charAt(0)) && run.length >= fence.length && line.trim() === run) {
      fence = null;
    }
  }
  return fence;
}

/** Cuts `text` to at most `maxChars`, stating the cut and closing a fence the cut left open. */
function truncate(text: string, maxChars: number): string {
  // The note's length barely depends on the number in it; size it for the largest.
  const noteRoom = `\n\n[truncated: ${String(text.length)} characters omitted]`.length;
  let closeRoom = 0;
  let head = "";
  let fence: string | null = null;
  // Closing a fence takes room, and making room moves the cut, which can change
  // whether a fence is open. Settle in a few passes; give up on the fence otherwise.
  for (let pass = 0; pass < 4; pass += 1) {
    let keep = Math.max(0, maxChars - noteRoom - closeRoom);
    const last = text.charCodeAt(keep - 1);
    // Do not cut a surrogate pair in half.
    if (keep > 0 && last >= 0xd800 && last <= 0xdbff) keep -= 1;
    head = text.slice(0, keep).trimEnd();
    fence = openFence(head);
    const needed = fence === null ? 0 : fence.length + 1;
    if (needed <= closeRoom) break;
    closeRoom = needed;
    if (pass === 3) {
      head = "";
      fence = null;
    }
  }
  const close = fence === null ? "" : `\n${fence}`;
  const omitted = text.length - head.length;
  return `${head}${close}\n\n[truncated: ${String(omitted)} characters omitted]`;
}

/**
 * Makes a text safe to post to the code host. Every outward post goes
 * through here.
 *
 * Invariants, for every input:
 * - No secret-shaped value survives: secrets are replaced before anything
 *   else, so a cut can never leave half a credential behind. The result
 *   reports the kinds found, never the values.
 * - The result is at most `maxChars` long when `maxChars` leaves room for the
 *   truncation note; a cut is stated in the text and never leaves a code
 *   fence open, so text the host appends afterwards stays outside it.
 * - Untrusted text cannot act: it cannot form a hidden marker, mention an
 *   account, or open a line with a command tag or a slash command.
 *
 * @throws {RangeError} if `maxChars` is not a positive integer.
 */
export function guardOutbound(text: string, options: OutboundOptions): GuardedText {
  if (!Number.isSafeInteger(options.maxChars) || options.maxChars <= 0) {
    throw new RangeError("maxChars must be a positive integer");
  }
  const clean = text.replaceAll("\0", "");
  const redacted = [...new Set(findSecrets(clean).map((span) => span.kind))];
  let out = redact(clean);
  if (options.origin === "untrusted") {
    out = defangTags(defangSlashCommands(defangMentions(defangMarkers(out))), options.commandTags);
  }
  const truncated = out.length > options.maxChars;
  if (truncated) out = truncate(out, options.maxChars);
  return { text: out, redacted, truncated };
}

/**
 * Guards untrusted text and wraps it in a fenced block for quoting inside a
 * host-written comment. The block cannot be closed by its content, so the
 * text stays visibly a quotation.
 */
export function quoteOutbound(text: string, options: Omit<OutboundOptions, "origin">): GuardedText {
  const guarded = guardOutbound(text, { ...options, origin: "untrusted" });
  return { ...guarded, text: quoteUntrusted(guarded.text) };
}
