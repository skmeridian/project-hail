import { commandAuthors } from "../forge/types.js";
import type { Actor, Comment } from "../forge/types.js";
import type { BodyTrust } from "./types.js";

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
 * Invariant: fails closed. An entry that carries an id matches only an
 * account with that same id, so renaming an account, or registering a
 * trusted account's old name, grants nothing. An entry without an id
 * matches by login. An unknown account, an empty login or an empty
 * allowlist is not trusted.
 */
export function isTrustedAuthor(account: Account | null | undefined, policy: TrustPolicy): boolean {
  if (account === null || account === undefined) return false;
  return policy.trustedAuthors.some((entry) =>
    entry.id !== undefined && entry.id !== "" ? sameId(entry, account) : sameLogin(entry, account),
  );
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
  /** Marker tag that holds a merge: `<!-- bot:hold-merge reason="..." -->`. */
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
  specPrefix: "Spec:",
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
  /** The previous assessment, or null when there is none. The caller stores each result as the next one's input. */
  readonly stored: StoredBodyState | null;
}

const FENCE = /^[ \t]*(`{3,}|~{3,})/u;

/** The lines of a text that are prose: not inside a fenced block and not a `>` quote. */
function proseLines(text: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r\n|\r|\n/u)) {
    const run = FENCE.exec(line)?.[1];
    if (fence === null) {
      if (run !== undefined) fence = run;
      else if (!line.trimStart().startsWith(">")) out.push(line);
    } else if (
      run !== undefined &&
      run.startsWith(fence.charAt(0)) &&
      run.length >= fence.length &&
      line.trim() === run
    ) {
      fence = null;
    }
  }
  return out;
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
  const marker = new RegExp(`<!--[ \\t]*${escapeRegExp(tag)}(?:[ \\t]+(.*?))?[ \\t]*-->`, "gu");
  const values: string[] = [];
  for (const line of lines) {
    for (const match of line.matchAll(marker)) {
      const rest = match[1] ?? "";
      const quoted = /"([^"]*)"/u.exec(rest)?.[1];
      if (values.length < MAX_BODY_ITEMS) values.push(clip(quoted ?? rest));
    }
  }
  return values;
}

function union(first: readonly string[], second: readonly string[]): string[] {
  return [...new Set([...first, ...second])].slice(0, MAX_BODY_ITEMS);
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
 *   yields none, whatever it contains.
 * - The host's own edit changes nothing about trust. When the last editor is
 *   one of Hail's identities, trust and `Spec:` lines are carried over from
 *   the stored assessment and nothing is read from the text the host wrote.
 * - A hold is lifted only by someone who may instruct. Holds found in the
 *   body always count, whoever wrote them. A hold the host has on record
 *   stays in force while the body is untrusted or was last edited by the
 *   host, so deleting the marker lifts nothing unless a trusted human did it.
 * - Text inside a fenced block or a `>` quote is an example or someone
 *   else's words: it is neither a `Spec:` line nor a marker.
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
  const lines = proseLines(input.body);
  let specLines: string[] = [];
  if (hostEdit) {
    specLines = trusted ? [...(input.stored?.specLines ?? [])] : [];
  } else if (trusted && markers.specPrefix !== "") {
    for (const line of lines) {
      const text = line.trimStart();
      if (!text.startsWith(markers.specPrefix)) continue;
      const rest = clip(text.slice(markers.specPrefix.length));
      if (rest !== "" && specLines.length < MAX_BODY_ITEMS) specLines.push(rest);
    }
  }
  const inBody = markerValues(lines, markers.hold);
  const mayLift = trusted && !hostEdit;
  return {
    trusted,
    lastEditor: input.editHistoryKnown ? (owner?.login ?? null) : null,
    specLines,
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

/** Finds command tags without reference to trust. Mirrors `mentionsTag` in `src/util/tags.ts`. */
function tagsIn(body: string, tags: CommandTags): CommandName[] {
  const lines = proseLines(body).map((line) => line.trimStart());
  return (Object.keys(tags) as CommandName[]).filter((name) => {
    const tag = tags[name];
    if (tag === "" || /\s/u.test(tag)) return false;
    return lines.some((line) => {
      if (!line.startsWith(tag)) return false;
      const next = line.charAt(tag.length);
      return next === "" || /\s/u.test(next);
    });
  });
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
 */
export function readCommands(
  comment: Comment,
  policy: TrustPolicy,
  tags: CommandTags = DEFAULT_COMMAND_TAGS,
): CommandReading {
  const commands = tagsIn(comment.body, tags);
  if (commands.length === 0) return { kind: "none", reason: "no-tag" };
  if (comment.minimized === true) return { kind: "none", reason: "minimized" };
  if (comment.lastEditor === undefined && comment.updatedAt === undefined) {
    return { kind: "none", reason: "edit-unknown" };
  }
  const authors = commandAuthors(comment);
  if (authors === null || authors.length === 0) return { kind: "none", reason: "edit-unknown" };
  for (const [index, account] of authors.entries()) {
    if (isSelf(account, policy)) return { kind: "none", reason: "self" };
    if (account.isBot === true) return { kind: "none", reason: "bot" };
    if (!isInstructionSource(account, policy)) {
      return { kind: "none", reason: index === 0 ? "untrusted-author" : "untrusted-editor" };
    }
  }
  return { kind: "commands", commands };
}
