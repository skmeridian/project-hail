/**
 * The commit message of a merge. It ends up in the base branch's history, so
 * it is built from trusted fields only: numbers, commit ids, operator-written
 * templates and trailers, and the pull request title only when its last
 * editor is trusted.
 */

import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";

/** The values a template may use. */
export interface CommitMessageFields {
  readonly number: number;
  readonly head: string;
  readonly baseBranch: string;
  /** The pull request title and whether its last editor is trusted; null when it could not be read. */
  readonly title: { readonly text: string; readonly trusted: boolean } | null;
}

/** A rendered message, or the reason the templates cannot be used. */
export type CommitMessage =
  | { readonly ok: true; readonly title: string; readonly body: string }
  | { readonly ok: false; readonly problem: string };

/** The placeholders a template may contain, written `{name}`. */
export const COMMIT_PLACEHOLDERS = ["number", "title", "head", "short_head", "base"] as const;

const MAX_TITLE = 200;
const MAX_FIELD = 200;
const PLACEHOLDER = /\{([a-z_]+)\}/gu;
const TRAILER = /^[A-Za-z][A-Za-z0-9-]*: \S.*$/u;

/** One line of plain text: control characters and line breaks become spaces, length is capped. */
function oneLine(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/gu, " ").trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : chars.slice(0, max).join("");
}

function fill(template: string, values: Readonly<Record<string, string>>): string | null {
  let unknown = false;
  const out = template.replace(PLACEHOLDER, (whole, name: string) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (value === undefined) {
      unknown = true;
      return whole;
    }
    return value;
  });
  return unknown ? null : out;
}

/**
 * Renders the commit title and body for a merge.
 *
 * Invariants:
 * - An untrusted or unreadable pull request title never enters the message;
 *   `{title}` then becomes `Merge pull request #<n>`.
 * - Every substituted value is a single line, so no field can add a line, a
 *   trailer or a second paragraph of its own.
 * - An unknown placeholder or a malformed trailer is an error, never text
 *   that is passed through.
 * - The body is never empty. A code host may take an empty one for none and
 *   write its own message, which can be made of the pull request's commits.
 * - Both parts went through the outbound guard, so they carry no secret.
 */
export function renderCommitMessage(
  templates: {
    readonly titleTemplate: string;
    readonly bodyTemplate: string;
    readonly trailers: readonly string[];
  },
  fields: CommitMessageFields,
): CommitMessage {
  const fallback = `Merge pull request #${String(fields.number)}`;
  const trusted =
    fields.title !== null && fields.title.trusted ? oneLine(fields.title.text, MAX_FIELD) : "";
  const values: Record<string, string> = {
    number: String(fields.number),
    title: trusted === "" ? fallback : trusted,
    head: oneLine(fields.head, MAX_FIELD),
    short_head: oneLine(fields.head, MAX_FIELD).slice(0, 7),
    base: oneLine(fields.baseBranch, MAX_FIELD),
  };

  const rawTitle = fill(templates.titleTemplate, values);
  const rawBody = fill(templates.bodyTemplate.replace(/\r\n?/gu, "\n"), values);
  if (rawTitle === null || rawBody === null) {
    return { ok: false, problem: "a commit message template uses an unknown placeholder" };
  }
  const title = oneLine(rawTitle, MAX_TITLE);
  if (title === "") return { ok: false, problem: "the commit title template renders to nothing" };
  for (const trailer of templates.trailers) {
    if (!TRAILER.test(trailer) || oneLine(trailer, Number.MAX_SAFE_INTEGER) !== trailer) {
      return {
        ok: false,
        problem: "a configured commit trailer is not a single `Key: value` line",
      };
    }
  }
  const body = rawBody.trim();
  const trailers = templates.trailers.join("\n");
  const parts = [body, trailers].filter((part) => part !== "");
  const text = parts.length === 0 ? `Head commit: ${values["head"] ?? ""}` : parts.join("\n\n");
  const guarded = (part: string): string =>
    guardOutbound(part, {
      origin: "host",
      maxChars: DEFAULT_MAX_COMMENT_CHARS,
      commandTags: [],
    }).text;
  return { ok: true, title: guarded(title), body: guarded(text) };
}
