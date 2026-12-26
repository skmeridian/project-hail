import { commandAuthors } from "../forge/types.js";
import type { Actor, BodyRevision, Comment } from "../forge/types.js";
import { holdMarks, holdWords } from "../util/holdTag.js";
import type { HoldMark } from "../util/holdTag.js";
import { INSTRUCTION_PREFIX, mentionsTag, scanProse, surelyBegins } from "../util/tags.js";

import type { BodyTrust, IgnoredSpecLines } from "./types.js";

/**
 * An account as the forge reports it: a login and, where the forge has one,
 * its stable account id. A login can be renamed and then re-registered by
 * someone else; an id cannot.
 */
export type Account = Actor & { readonly id?: string };

/** One allowlist entry. With an `id` the entry is bound to that account whatever it is called today. */
export interface AccountRef {
  readonly login: string;
  /** The forge's stable account id. Set it wherever the forge has one. */
  readonly id?: string;
}

/**
 * Trust is decided by provenance: who wrote a text and who last changed it.
 * Two questions are kept apart on purpose.
 *
 * - May this account opt a pull request in? ({@link isTrustedAuthor})
 * - May this account's text be read as an instruction? ({@link isInstructionSource})
 *
 * The second is narrower. Hail's own identities post model output, so their
 * text is never an instruction, even when the same account is on the allowlist.
 */
export interface TrustPolicy {
  /** Accounts whose pull requests may be opted in. Empty means nobody: there is no default allowlist. */
  readonly trustedAuthors: readonly AccountRef[];
  /**
   * Every account Hail (or a co-tenant bot it shares the repository with)
   * writes under: the bot identity and the operator identity. Text from these
   * accounts is never a command and never makes a body trusted.
   */
  readonly selfAccounts: readonly AccountRef[];
}

/** Folds a login for comparison. Forges compare logins without regard to case. */
function fold(login: string): string {
  return login.trim().toLowerCase();
}

function sameLogin(entry: AccountRef, account: Account): boolean {
  return fold(entry.login) !== "" && fold(entry.login) === fold(account.login);
}

function sameId(entry: AccountRef, account: Account): boolean {
  return entry.id !== undefined && entry.id !== "" && entry.id === account.id;
}

/**
 * True when the account is one of Hail's own identities.
 *
 * Invariant: errs towards "self". A match on the id or on the login is
 * enough, because wrongly treating an account as the bot only withholds
 * trust, while missing the bot's own account would let model output instruct.
 */
export function isSelf(account: Account | null | undefined, policy: TrustPolicy): boolean {
  if (account === null || account === undefined) return false;
  return policy.selfAccounts.some((entry) => sameId(entry, account) || sameLogin(entry, account));
}

/**
 * True when the account's pull requests may be opted in.
 *
 * Invariant: fails closed, and decides on the forge's stable account id
 * alone. An entry matches only an account with that same id, so renaming an
 * account, or registering a trusted account's old name, grants nothing. An
 * entry without an id matches nobody, and an account the forge reported
 * without an id is trusted by no entry: a login is never the basis of trust.
 * An unknown account or an empty allowlist is not trusted.
 */
export function isTrustedAuthor(account: Account | null | undefined, policy: TrustPolicy): boolean {
  if (account === null || account === undefined) return false;
  return policy.trustedAuthors.some((entry) => sameId(entry, account));
}

/**
 * True when text written by the account may be read as an instruction (a
 * command tag, a `Spec:` line).
 *
 * Invariant: only an allowlisted human is an instruction source. One of
 * Hail's own identities never is, and neither is any account the forge
 * marks as a bot, because what those accounts post can be model output.
 */
export function isInstructionSource(
  account: Account | null | undefined,
  policy: TrustPolicy,
): boolean {
  return isTrustedAuthor(account, policy) && !isSelf(account, policy) && account?.isBot !== true;
}

/** The markers and prefix read from a pull request body. All configurable; these are the defaults. */
export interface BodyMarkers {
  /** Tag that holds a merge, at the start of a line or as a marker: `<!-- bot:hold-merge reason="..." -->`. */
  readonly hold: string;
  /** Marker tag that requires evidence: `<!-- bot:require-evidence "..." -->`. */
  readonly requireEvidence: string;
  /** Line prefix of an instruction line. */
  readonly specPrefix: string;
}

/** Default body markers. */
export const DEFAULT_BODY_MARKERS: BodyMarkers = {
  hold: "bot:hold-merge",
  requireEvidence: "bot:require-evidence",
  specPrefix: INSTRUCTION_PREFIX,
};

/** Most `Spec:` lines, holds or evidence requirements read from one body. */
export const MAX_BODY_ITEMS = 20;
/** Longest `Spec:` line, hold reason or evidence requirement kept; longer ones are cut. */
export const MAX_BODY_ITEM_CHARS = 300;

/**
 * What the host recorded the last time it assessed this pull request's body.
 * It is host-owned state from the database, never read back from the forge.
 */
export interface StoredBodyState {
  readonly trusted: boolean;
  readonly specLines: readonly string[];
  readonly holds: readonly string[];
}

/** What the host read about a pull request body's provenance. */
export interface BodyProvenance {
  readonly body: string;
  readonly author: Account | null;
  /** The last editor. `null`: the forge reports that nobody edited the body. */
  readonly lastEditor: Account | null;
  /** False when the forge cannot say who last edited a body; the body is then never trusted. */
  readonly editHistoryKnown: boolean;
  /**
   * Every version of the body, newest first. Without it a body that somebody
   * edited gives no `Spec:` line. Not needed for one that nobody edited.
   */
  readonly revisions?: readonly BodyRevision[];
  /** The previous assessment, or null when there is none. The caller stores each result as the next one's input. */
  readonly stored: StoredBodyState | null;
}

/**
 * The lines of a text that may instruct: those whose start renders as prose.
 * The one scanner in `src/util/tags.ts` decides; this module has none of its own.
 */
function instructionLines(text: string): string[] {
  return scanProse(text)
    .filter(surelyBegins)
    .filter((line) => !line.inert)
    .map((line) => line.text);
}

/**
 * The lines of a text a marker is read from: every line except those inside
 * a fenced block or a quote, as the one scanner sees them. Wider than
 * {@link instructionLines} on purpose. A marker is itself an HTML comment and
 * a hold fails closed, so a marker on an indented line or after a stray
 * unclosed comment still counts.
 */
function markerLines(text: string): string[] {
  return scanProse(text)
    .filter((line) => line.reason !== "fence" && line.reason !== "quote")
    .map((line) => line.text);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

function clip(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > MAX_BODY_ITEM_CHARS ? flat.slice(0, MAX_BODY_ITEM_CHARS) : flat;
}

/**
 * Values of every `<!-- <tag> ... -->` marker on prose lines. The value is the
 * quoted string when there is one, otherwise whatever follows the tag; a bare
 * marker yields "". Reading is generous because a marker a human meant but
 * mistyped must still count.
 */
function markerValues(lines: readonly string[], tag: string): string[] {
  const start = new RegExp(`<!--[ \\t]*${escapeRegExp(tag)}(?=[ \\t]|-->)`, "gu");
  const values: string[] = [];
  for (const line of lines) {
    start.lastIndex = 0;
    while (values.length < MAX_BODY_ITEMS && start.test(line)) {
      const end = line.indexOf("-->", start.lastIndex);
      // No marker after this one can have an end either.
      if (end < 0) break;
      const rest = line.slice(start.lastIndex, end);
      const quoted = /"([^"]*)"/u.exec(rest)?.[1];
      values.push(clip(quoted ?? rest));
      start.lastIndex = end + "-->".length;
    }
  }
  return values;
}

function union(first: readonly string[], second: readonly string[]): string[] {
  return [...new Set([...first, ...second])].slice(0, MAX_BODY_ITEMS);
}

/** The `Spec:` lines in a body, whoever wrote them: the whole line, and the text it gives. */
function specLinesOf(body: string, prefix: string): { line: string; text: string }[] {
  if (prefix === "") return [];
  return instructionLines(body)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(prefix))
    .map((line) => ({ line, text: clip(line.slice(prefix.length)) }))
    .filter(({ text }) => text !== "")
    .slice(0, MAX_BODY_ITEMS);
}

/** The same text, whatever its line endings. */
function sameLines(a: string, b: string): boolean {
  return a.replaceAll("\r\n", "\n") === b.replaceAll("\r\n", "\n");
}

/** Whether the last line of `body` is the beginning of `line` and not all of it: a text that was cut there. */
function endsInside(body: string, line: string): boolean {
  const last = body.slice(body.lastIndexOf("\n") + 1).trim();
  return last !== "" && last !== line && line.startsWith(last);
}

/**
 * Who may have brought each `Spec:` line of the newest version in: the editor
 * of the oldest version since which the line has always been there. Pure.
 *
 * Invariants:
 * - A line is there only as a whole line that instructs. One that was in a
 *   code block or a quote before is brought in by whoever took that away.
 * - When the version before that ends inside the line, its text may have been
 *   cut there, so its editor may have written the line as well.
 */
function bringersOf(
  lines: readonly { readonly line: string }[],
  revisions: readonly BodyRevision[],
): (Account | null)[][] {
  const versions = revisions.map(({ body, editor }) => ({
    ...{ body, editor },
    has: new Set(instructionLines(body).map((text) => text.trim())),
  }));
  return lines.map(({ line }) => {
    const gone = versions.findIndex(({ has }) => !has.has(line));
    const before = gone < 0 ? undefined : versions[gone];
    const by = versions[gone < 0 ? versions.length - 1 : gone - 1]?.editor ?? null;
    return before !== undefined && endsInside(before.body, line) ? [by, before.editor] : [by];
  });
}

/**
 * The holds a pull request body asks for, whoever wrote them, with their
 * lines: with `tag`, the configured word, or with the default one, which holds
 * also after a rename. Pure. A bare tag counts and has the reason "".
 * Untrusted text.
 */
export function bodyHolds(body: string, tag: string): HoldMark[] {
  return holdWords(tag)
    .flatMap((word) => holdMarks(body, word))
    .sort((a, b) => a.line - b.line)
    .slice(0, MAX_BODY_ITEMS)
    .map(({ reason, line }) => ({ reason: clip(reason), line }));
}

/**
 * Reads a pull request body: whether it may instruct, and what it holds or
 * requires.
 *
 * Invariants:
 * - The whole body is trusted or none of it is. It is trusted only when the
 *   forge reports edit history and the account that last changed it (the
 *   last editor, or the author when nobody edited it) is an instruction
 *   source. Forges report only the last editor, so there is no per-line
 *   provenance to rely on.
 * - `Spec:` lines are taken from a trusted body only. An untrusted body
 *   yields none, whatever it contains; `ignoredSpecLines` then says how many
 *   there are and why they do not count.
 * - In a body that was edited, a line counts only when the account that
 *   brought it in is an instruction source as well: the last editor may have
 *   changed something else and never seen the line. None counts when the
 *   history is not complete, or its newest version is not this body.
 * - The host's own edit changes nothing about trust. When the last editor is
 *   one of Hail's identities, trust and `Spec:` lines are carried over from
 *   the stored assessment and nothing is read from the text the host wrote.
 * - A hold is lifted only by someone who may instruct. Holds found in the
 *   body always count, whoever wrote them. A hold the host has on record
 *   stays in force while the body is untrusted or was last edited by the
 *   host, so deleting the marker lifts nothing unless a trusted human did it.
 * - Text inside a fenced block or a `>` quote is an example or someone
 *   else's words: it is neither a `Spec:` line nor a marker. A `Spec:` line
 *   must also render as prose: one inside an HTML comment, an indented code
 *   block or a multi-line code span instructs nobody. What is prose is
 *   decided by the one scanner in `src/util/tags.ts`.
 *
 * Hold reasons and evidence requirements are untrusted text.
 */
export function assessBody(
  input: BodyProvenance,
  policy: TrustPolicy,
  markers: BodyMarkers = DEFAULT_BODY_MARKERS,
): BodyTrust {
  const owner = input.lastEditor ?? input.author;
  const hostEdit = input.editHistoryKnown && isSelf(owner, policy);
  const trusted = hostEdit
    ? input.stored?.trusted === true
    : input.editHistoryKnown && isInstructionSource(owner, policy);
  const lines = markerLines(input.body);
  const inText = specLinesOf(input.body, markers.specPrefix);
  const ownText = input.lastEditor === null;
  const versions = ownText ? [{ body: input.body, editor: input.author }] : input.revisions;
  const complete = versions?.[0] !== undefined && sameLines(versions[0].body, input.body);
  const bringers = complete ? bringersOf(inText, versions) : [];
  const own = inText.filter((_, index) =>
    bringers[index]?.every((by) => isInstructionSource(by, policy)),
  );
  const specLines = !trusted
    ? []
    : hostEdit
      ? [...(input.stored?.specLines ?? [])]
      : own.map(({ text }) => text);
  const refused = inText.length - own.length;
  const ignored: IgnoredSpecLines | null =
    trusted && (hostEdit || refused === 0)
      ? null
      : trusted
        ? { count: refused, reason: complete ? "line-not-trusted" : "history-incomplete" }
        : inText.length === 0
          ? null
          : {
              count: inText.length,
              reason: !input.editHistoryKnown
                ? "last-editor-unknown"
                : hostEdit
                  ? "edited-by-hail"
                  : "last-editor-not-trusted",
            };
  const inBody = bodyHolds(input.body, markers.hold).map(({ reason }) => reason);
  const mayLift = trusted && !hostEdit;
  return {
    trusted,
    lastEditor: input.editHistoryKnown ? (owner?.login ?? null) : null,
    specLines,
    ...(ignored === null ? {} : { ignoredSpecLines: ignored }),
    holds: mayLift ? inBody : union(input.stored?.holds ?? [], inBody),
    requiredEvidence: markerValues(lines, markers.requireEvidence).filter((value) => value !== ""),
  };
}

/** A command a trusted human can give in a comment. */
export type CommandName = "fix" | "review" | "retry";

/** The plain-text tag of each command. All configurable; these are the defaults. */
export type CommandTags = Readonly<Record<CommandName, string>>;

/** Default command tags. */
export const DEFAULT_COMMAND_TAGS: CommandTags = {
  fix: "bot:fix",
  review: "bot:review",
  retry: "bot:retry",
};

/** The result of reading a comment for commands. */
export type CommandReading =
  | { readonly kind: "commands"; readonly commands: readonly CommandName[] }
  | {
      readonly kind: "none";
      /** Stable lowercase code, for the `route.*` log events. */
      readonly reason:
        | "no-tag"
        | "minimized"
        | "edit-unknown"
        | "self"
        | "bot"
        | "untrusted-author"
        | "untrusted-editor";
    };

/**
 * Finds command tags without reference to trust. `mentionsTag` in
 * `src/util/tags.ts` is the only reader of what counts as a tag.
 */
function tagsIn(body: string, tags: CommandTags): CommandName[] {
  return (Object.keys(tags) as CommandName[]).filter((name) => mentionsTag(body, tags[name]));
}

/**
 * SEAM (single command-trust predicate). Whether the accounts behind a
 * comment may command is decided here and nowhere else in the pipeline.
 * `src/authz` does not yet expose a predicate over the same facts
 * (`authorizeCommand` decides from roles and still reads edits differently).
 * When it does, this function's body becomes a call to it and the checks
 * below are deleted, so exactly one predicate exists.
 *
 * Returns null when the comment may command, otherwise the refusal code.
 */
function commandTrustRefusal(
  comment: Comment,
  policy: TrustPolicy,
): Exclude<Extract<CommandReading, { kind: "none" }>["reason"], "no-tag"> | null {
  if (comment.minimized === true) return "minimized";
  if (comment.lastEditor === undefined && comment.updatedAt === undefined) return "edit-unknown";
  const authors = commandAuthors(comment);
  if (authors === null || authors.length === 0) return "edit-unknown";
  for (const [index, account] of authors.entries()) {
    if (isSelf(account, policy)) return "self";
    if (account.isBot === true) return "bot";
    if (!isInstructionSource(account, policy)) {
      return index === 0 ? "untrusted-author" : "untrusted-editor";
    }
  }
  return null;
}

/**
 * Reads a comment for commands.
 *
 * Invariants:
 * - Who must be trusted is decided by the one shared rule, `commandAuthors`
 *   in the forge contract: the author and, when the comment was edited, its
 *   last editor. Every one of them must be an instruction source.
 * - Fails closed on what is not known. A comment whose edit state the forge
 *   does not report at all (no last editor and no update time) is not a
 *   command, and neither is one the shared rule cannot attribute.
 * - A comment by one of Hail's own identities, or by any bot account, is
 *   never a command: such comments can carry model output, and the bot's
 *   own writes must not start work.
 * - A hidden comment is not a command.
 * - A tag counts only where `mentionsTag` says it opens a line of prose: not
 *   in a fenced or indented code block (in a list too), a quote, an HTML
 *   comment or a code span, even one that began on an earlier line.
 */
export function readCommands(
  comment: Comment,
  policy: TrustPolicy,
  tags: CommandTags = DEFAULT_COMMAND_TAGS,
): CommandReading {
  const commands = tagsIn(comment.body, tags);
  if (commands.length === 0) return { kind: "none", reason: "no-tag" };
  const refusal = commandTrustRefusal(comment, policy);
  if (refusal !== null) return { kind: "none", reason: refusal };
  return { kind: "commands", commands };
}
