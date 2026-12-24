import type { Actor } from "../forge/types.js";
import type { SpecLine } from "./protocol/claims.js";
import type { BodyTrust } from "./types.js";

/**
 * Trust is decided by provenance: who wrote a text and who last changed it.
 * Two questions are kept apart on purpose.
 *
 * - May this account opt a pull request in? ({@link isTrustedAuthor})
 * - May this account's text be read as an instruction? ({@link isInstructionSource})
 *
 * The second is narrower. Hail's own identities post model output, so their
 * text is never an instruction, even when the same login is on the allowlist.
 */
export interface TrustPolicy {
  /** Logins whose pull requests may be opted in. Empty means nobody: there is no default allowlist. */
  readonly trustedAuthors: readonly string[];
  /**
   * Every login Hail (or a co-tenant bot it shares the repository with) writes
   * under: the bot identity and the operator identity. Text from these
   * accounts is never a command and never makes a body trusted.
   */
  readonly selfLogins: readonly string[];
}

/** Folds a login for comparison. Forges compare logins without regard to case. */
function fold(login: string): string {
  return login.trim().toLowerCase();
}

function has(list: readonly string[], login: string): boolean {
  const wanted = fold(login);
  return wanted !== "" && list.some((entry) => fold(entry) === wanted);
}

/** True when the actor is one of Hail's own identities. */
export function isSelf(actor: Actor | null | undefined, policy: TrustPolicy): boolean {
  return actor !== null && actor !== undefined && has(policy.selfLogins, actor.login);
}

/**
 * True when the actor's pull requests may be opted in.
 *
 * Invariant: fails closed. An unknown actor, an empty login or an empty
 * allowlist is not trusted.
 */
export function isTrustedAuthor(actor: Actor | null | undefined, policy: TrustPolicy): boolean {
  return actor !== null && actor !== undefined && has(policy.trustedAuthors, actor.login);
}

/**
 * True when text written by the actor may be read as an instruction (a
 * command tag, a `Spec:` line).
 *
 * Invariant: only an allowlisted human is an instruction source. One of
 * Hail's own identities never is, and neither is any account the forge
 * marks as a bot, because what those accounts post can be model output.
 */
export function isInstructionSource(actor: Actor | null | undefined, policy: TrustPolicy): boolean {
  return isTrustedAuthor(actor, policy) && !isSelf(actor, policy) && actor?.isBot !== true;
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

/** What the host read about a pull request body's provenance. */
export interface BodyProvenance {
  readonly body: string;
  readonly author: Actor | null;
  /** The last editor. `null`: the forge reports that nobody edited the body. */
  readonly lastEditor: Actor | null;
  /** False when the forge cannot say who last edited a body; the body is then never trusted. */
  readonly editHistoryKnown: boolean;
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
 * - Holds and evidence requirements can only make the gate stricter, so they
 *   are honoured from any body, trusted or not. Their text is still
 *   untrusted data.
 * - Text inside a fenced block or a `>` quote is an example or someone
 *   else's words: it is neither a `Spec:` line nor a marker.
 */
export function assessBody(
  input: BodyProvenance,
  policy: TrustPolicy,
  markers: BodyMarkers = DEFAULT_BODY_MARKERS,
): BodyTrust {
  const owner = input.lastEditor ?? input.author;
  const trusted = input.editHistoryKnown && isInstructionSource(owner, policy);
  const lines = proseLines(input.body);
  const specLines: string[] = [];
  if (trusted && markers.specPrefix !== "") {
    for (const line of lines) {
      const text = line.trimStart();
      if (!text.startsWith(markers.specPrefix)) continue;
      const rest = clip(text.slice(markers.specPrefix.length));
      if (rest !== "" && specLines.length < MAX_BODY_ITEMS) specLines.push(rest);
    }
  }
  return {
    trusted,
    lastEditor: input.editHistoryKnown ? (owner?.login ?? null) : null,
    specLines,
    holds: markerValues(lines, markers.hold),
    requiredEvidence: markerValues(lines, markers.requireEvidence).filter((value) => value !== ""),
  };
}

/** Gives trusted `Spec:` lines the short ids (`S1`, `S2`, ...) that prompts and declines refer to. */
export function numberSpecLines(specLines: readonly string[]): SpecLine[] {
  return specLines.map((text, index) => ({ id: `S${String(index + 1)}`, text }));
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

/** What the host read about one comment. */
export interface CommentProvenance {
  readonly body: string;
  readonly author: Actor | null;
  /** The last editor when the comment was edited. `null` or absent: not edited, or the editor is not reported. */
  readonly lastEditor?: Actor | null;
  /** True when the forge says the comment was edited. With no reported editor, an edited comment is not a command. */
  readonly edited?: boolean;
  /** True when the comment was hidden or minimised on the forge. */
  readonly minimized?: boolean;
}

/** The result of reading a comment for commands. */
export type CommandReading =
  | { readonly kind: "commands"; readonly commands: readonly CommandName[] }
  | {
      readonly kind: "none";
      /** Stable lowercase code, for the `route.*` log events. */
      readonly reason:
        "no-tag" | "self" | "bot" | "untrusted-author" | "untrusted-editor" | "minimized";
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
 * - A tag is a command only when it opens a prose line of a comment whose
 *   author is an instruction source. A comment by one of Hail's own
 *   identities, or by any bot account, is never a command: such comments can
 *   carry model output, and the bot's own writes must not start work.
 * - An edited comment needs a trusted last editor too. If the forge says the
 *   comment was edited but not by whom, it is not a command.
 * - A hidden comment is not a command.
 */
export function readCommands(
  comment: CommentProvenance,
  policy: TrustPolicy,
  tags: CommandTags = DEFAULT_COMMAND_TAGS,
): CommandReading {
  const commands = tagsIn(comment.body, tags);
  if (commands.length === 0) return { kind: "none", reason: "no-tag" };
  if (isSelf(comment.author, policy)) return { kind: "none", reason: "self" };
  if (comment.author?.isBot === true) return { kind: "none", reason: "bot" };
  if (!isInstructionSource(comment.author, policy)) {
    return { kind: "none", reason: "untrusted-author" };
  }
  const editor = comment.lastEditor ?? null;
  if (editor === null ? comment.edited === true : !isInstructionSource(editor, policy)) {
    return { kind: "none", reason: "untrusted-editor" };
  }
  if (comment.minimized === true) return { kind: "none", reason: "minimized" };
  return { kind: "commands", commands };
}
