/**
 * Whether a merge of the base branch left out a change of the base, and what
 * a person can accept. Pure: the scan and the acceptances are already read.
 *
 * A guess (`unsure`) and a file that was deleted or moved (`gone`) stop
 * nothing. A cut-off marker (`more`) blocks only when a plain loss or a
 * lasting failure can be among what was left out. `too-long` is asked again
 * and never passes on its own.
 */
import { createHash } from "node:crypto";

import { quotedPath } from "../limits/conflictTries.js";
import { MAX_NOTICE_FIELD_CHARS } from "../notices.js";

import type { Notice } from "../types.js";
import type { BaseChange, ScanInput } from "./inputs.js";

/** The gate condition. */
export const LOST_BASE_CHANGES = "lost-base-changes";

/**
 * One acceptance of named paths of one merge. The key is `<comment id>:<merge>`
 * and names no head, so a new head that still contains the merge keeps it.
 */
export const BASE_LOSS_ACCEPTED_EFFECT = "base-loss-accepted";

/** The one confirmation that an acceptance was recorded. The key is the comment id. */
export const BASE_LOSS_TOLD_EFFECT = "base-loss-told";

/** The one answer that a command did not accept what it named. The key is the comment id. */
export const BASE_LOSS_REFUSED_EFFECT = "command.base-loss-refused";

/**
 * One acceptance of named paths, or of a merge that could not be compared.
 * `whole` is the bare word `all`. A file whose name is `all` is an ordinary
 * path and does not set it. `named` is set when a whole acceptance also names
 * files. The stored marker `["all"]` does not, so that word never clears a
 * file named `all`.
 */
export interface AcceptedLoss {
  readonly merge: string;
  readonly paths: readonly string[];
  readonly whole?: boolean;
  readonly named?: boolean;
}

/** What still stands against the merge after the acceptances. */
export type Outstanding =
  | {
      readonly kind: "lost";
      readonly merge: string;
      readonly path: string;
      readonly missing: readonly string[];
      readonly compared?: number;
      readonly lines?: number;
    }
  | { readonly kind: "uncompared"; readonly merge: string; readonly because: string }
  /**
   * Plain losses of one merge that could not all be stored by path. `left`
   * is how many; null is an older stored row that did not keep the number.
   * Nothing accepts them.
   */
  | { readonly kind: "unnamed"; readonly merge: string; readonly left: number | null }
  | { readonly kind: "more" }
  /** The comparison stopped early (`too-long`). It is asked again and clears nothing. */
  | { readonly kind: "again" };

/** What the condition decides. `pass` includes report mode, which stops nothing. */
export type LostJudgement =
  | { readonly kind: "pass" }
  | { readonly kind: "pending" | "stale" | "unreadable" | "failed" }
  | { readonly kind: "lost" | "uncompared"; readonly hash: string; readonly reason: string };

/** The sentence of a plain loss. No path or line is in it. */
export const LOST_MESSAGE = "A merge of the base branch left out a change of the base.";

/** The sentence of a comparison that will not succeed on another try. */
export const UNCOMPARED_MESSAGE =
  "A merge of the base branch could not be compared, and trying again would not change that.";

/** How many paths one notice names. The rest are counted, and the digest still covers them. */
const SHOWN = 8;

/** The longest reason the command keeps. A longer one is refused, not cut. */
export const MAX_REASON_CHARS = 500;

const HEX = /^[0-9a-f]{7,64}$/iu;

/**
 * True when every cut-off marker can only be hiding a guess. A marker with
 * no guess beside it can be hiding a plain loss or a lasting failure.
 * `too-long` is neither: the run is asked again on its own.
 */
function cutIsOnlyGuesses(changes: readonly BaseChange[]): boolean {
  let guess = false;
  let more = false;
  for (const change of changes) {
    if (change.what === "unsure" || change.what === "gone") guess = true;
    else if (change.what === "more") more = true;
    else if (change.what === "not-judged" && change.because === "too-long") continue;
    else return false;
  }
  return guess && more;
}

/**
 * Older stored causes that hid a plain loss inside one `not-judged` row.
 * They are not a failure to compare, and `all` does not accept them.
 */
const HIDES_LOSS = new Set(["path-not-readable", "too-many-files"]);

/**
 * The files one acceptance clears. The bare word `all`, stored as the only
 * path of a whole acceptance, is not a file. A whole acceptance that also
 * named files clears those files too.
 */
function filesOf(one: AcceptedLoss): readonly string[] {
  if (
    one.whole === true &&
    one.named !== true &&
    one.paths.length === 1 &&
    one.paths[0] === "all"
  ) {
    return [];
  }
  return one.paths;
}

/**
 * What of the stored comparison still stands.
 * An acceptance clears only the paths it names, of that one merge. `all`
 * clears only a lasting failure to compare that merge. Nothing clears an
 * unnamed count, `more`, or a run that stopped early.
 */
export function outstandingOf(
  changes: readonly BaseChange[],
  accepted: readonly AcceptedLoss[],
): Outstanding[] {
  const cleared = (merge: string, path: string): boolean =>
    accepted.some((one) => one.merge === merge && filesOf(one).includes(path));
  const whole = (merge: string): boolean =>
    accepted.some((one) => one.merge === merge && one.whole === true);
  const guessesCut = cutIsOnlyGuesses(changes);
  const items: Outstanding[] = [];
  for (const change of changes) {
    if (change.what === "lost" && !cleared(change.merge, change.path)) {
      const partial =
        change.compared !== undefined &&
        change.lines !== undefined &&
        change.compared < change.lines
          ? { compared: change.compared, lines: change.lines }
          : {};
      items.push({
        ...{ kind: "lost", merge: change.merge, path: change.path, missing: change.missing },
        ...partial,
      });
    } else if (change.what === "unnamed") {
      items.push({ kind: "unnamed", merge: change.merge, left: change.left });
    } else if (change.what === "not-judged" && change.because === "too-long") {
      items.push({ kind: "again" });
    } else if (change.what === "not-judged" && HIDES_LOSS.has(change.because)) {
      items.push({ kind: "unnamed", merge: change.merge, left: null });
    } else if (change.what === "not-judged" && !whole(change.merge)) {
      items.push({ kind: "uncompared", merge: change.merge, because: change.because });
    } else if (change.what === "more" && !guessesCut) {
      items.push({ kind: "more" });
    }
  }
  return items;
}

/** Twelve hex characters of the outstanding set, so one notice is one set. */
export function digestOf(items: readonly Outstanding[]): string {
  const lines = items.map((item) => {
    if (item.kind === "lost") return JSON.stringify(["lost", item.merge, item.path]);
    if (item.kind === "uncompared") return JSON.stringify(["uncompared", item.merge, item.because]);
    if (item.kind === "unnamed") return JSON.stringify(["unnamed", item.merge, item.left]);
    if (item.kind === "again") return JSON.stringify(["again"]);
    return JSON.stringify(["more"]);
  });
  return createHash("sha256").update(lines.sort().join("\n")).digest("hex").slice(0, 12);
}

function judged(items: readonly Outstanding[]): LostJudgement {
  // A run that stopped early is asked again. It does not hide a loss or a
  // lasting failure that was stored beside it, and it never passes alone.
  const standing = items.filter((item) => item.kind !== "again");
  if (standing.length === 0) {
    return items.some((item) => item.kind === "again") ? { kind: "unreadable" } : { kind: "pass" };
  }
  const hash = digestOf(standing);
  // Written out, so the reader of reason codes can name each one.
  if (standing.some((item) => item.kind === "lost" || item.kind === "unnamed")) {
    return { kind: "lost", hash, reason: `base-changes-lost-${hash}` };
  }
  return { kind: "uncompared", hash, reason: `base-changes-uncompared-${hash}` };
}

/**
 * The condition for this head. Report mode passes even while the scan is
 * missing: a wait would stop the merge. Absent means nobody asked.
 */
export function judgeLostBase(
  scan: ScanInput | undefined,
  head: string,
  mode: "block" | "report",
  accepted: readonly AcceptedLoss[],
): LostJudgement {
  if (mode === "report" || scan === undefined) return { kind: "pass" };
  if (scan.head !== head) return { kind: "stale" };
  if (scan.outcome === "pending") return { kind: "pending" };
  if (scan.outcome === "unreadable") return { kind: scan.tried === true ? "failed" : "unreadable" };
  if (scan.outcome === "clean" || scan.outcome === "not-scanned") return { kind: "pass" };
  return judged(outstandingOf(scan.baseChanges ?? [], accepted));
}

const BECAUSE: Readonly<Record<string, string>> = {
  "no-common-commit": "the commits share no parent",
  "too-many-merges": "there are more merges than can be compared",
  "commit-gone": "the commit is no longer there",
};

/** A stored cause as words. Anything else that is not a code is not repeated. */
function becauseWords(because: string): string {
  return (
    BECAUSE[because] ??
    (/^[a-z0-9-]+$/u.test(because) ? because.replaceAll("-", " ") : "the comparison failed")
  );
}

/** The words the offered command uses until a person writes the reason. */
export const REASON_PLACEHOLDER = "the reason in words";

/**
 * Room under the notice field cap. A posted action is cut at that cap, and
 * the cut keeps the end, which is the reason. A command has to be shorter.
 */
const COMMAND_BUDGET = MAX_NOTICE_FIELD_CHARS - 200;

const PASTE_LEAD = "Paste this comment and replace the reason: ";

/** A letter, a digit, or one of `/ . _`. A hyphen is decided with its run. */
function isSafeUnit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 46 ||
    code === 47 ||
    code === 95
  );
}

/**
 * A path as one JSON string. Every UTF-16 unit outside letters, digits and
 * `/ . _ -` is `\u` and four hex digits, and so is each hyphen in a run of
 * two or more. Posting then cannot change the path: a mention, a space, a
 * quote, a backtick, a comment or a command word stays data.
 */
function commandToken(path: string): string {
  let out = '"';
  let index = 0;
  while (index < path.length) {
    if (path.charAt(index) === "-") {
      let end = index + 1;
      while (end < path.length && path.charAt(end) === "-") end += 1;
      if (end - index === 1) out += "-";
      else for (let unit = index; unit < end; unit += 1) out += "\\u002d";
      index = end;
      continue;
    }
    const code = path.charCodeAt(index);
    out += isSafeUnit(code) ? path.charAt(index) : `\\u${code.toString(16).padStart(4, "0")}`;
    index += 1;
  }
  return `${out}"`;
}

/**
 * The comment a person pastes. The reason is a placeholder they replace.
 * File paths are JSON strings, so a file named `all` is not the bare word.
 * `whole` is that word, for a merge that could not be compared.
 */
export function pasteCommand(
  tag: string,
  merge: string,
  paths: readonly string[],
  whole = false,
): string {
  const tokens = whole ? ["all"] : paths.map((path) => commandToken(path));
  return `${tag} ${merge} ${tokens.join(" ")} -- ${REASON_PLACEHOLDER}`;
}

/** The offered comment, as one action. `whole` is the bare word `all`. */
function pasteAction(tag: string, merge: string, paths: readonly string[], whole = false): string {
  return `${PASTE_LEAD}\`${pasteCommand(tag, merge, paths, whole)}\``;
}

/**
 * One command per batch of paths, each complete and under the field cap.
 * A single path that cannot fit is not cut: the action says to write the command by hand, or to repair the merge.
 */
function commandActions(tag: string, merge: string, paths: readonly string[]): string[] {
  const actions: string[] = [];
  let batch: string[] = [];
  const flush = (): void => {
    if (batch.length === 0) return;
    actions.push(pasteAction(tag, merge, batch));
    batch = [];
  };
  for (const path of paths) {
    if (pasteAction(tag, merge, [path]).length > COMMAND_BUDGET) {
      flush();
      actions.push(
        `The command for ${quotedPath(path)} is too long to offer here. Write the command yourself, or repair the merge.`,
      );
      continue;
    }
    if (batch.length > 0 && pasteAction(tag, merge, [...batch, path]).length > COMMAND_BUDGET) {
      flush();
    }
    batch.push(path);
  }
  flush();
  return actions;
}

/** How many changes of one merge could not be named, in the notice's words. */
function unnamedSentence(merge: string, left: number | null): string {
  const count = left === null ? "changes" : `${String(left)} changes`;
  return `Merge ${merge} left out ${count} that cannot all be named. The merge has to be repaired, or the setting changed.`;
}

/** The why and the actions of the one notice, or of the remark that stops nothing. */
export function lostBaseWords(
  items: readonly Outstanding[],
  tag: string,
): { readonly why: string; readonly actions: readonly string[] } {
  const lost = items.filter((item) => item.kind === "lost");
  const unread = items.filter((item) => item.kind === "uncompared");
  const unnamed = items.filter((item) => item.kind === "unnamed");
  const more = items.some((item) => item.kind === "more");
  const shown = lost.slice(0, SHOWN);
  const parts: string[] = [];
  if (lost.length > 0 || unnamed.length > 0) parts.push(LOST_MESSAGE);
  if (unread.length > 0 || more) parts.push(UNCOMPARED_MESSAGE);
  for (const item of shown) {
    const bits = [`Merge ${item.merge} left out ${quotedPath(item.path)}.`];
    if (item.compared !== undefined && item.lines !== undefined) {
      bits.push(`${String(item.compared)} of the ${String(item.lines)} lines were compared.`);
    }
    if (item.missing.length > 0) {
      bits.push(`Missing lines: ${item.missing.map((line) => quotedPath(line)).join(", ")}.`);
    }
    parts.push(bits.join(" "));
  }
  const hidden = lost.length - shown.length;
  if (hidden > 0) parts.push(`${String(hidden)} more paths were left out of this notice.`);
  for (const item of unnamed) parts.push(unnamedSentence(item.merge, item.left));
  for (const item of unread) {
    parts.push(`Merge ${item.merge} could not be compared: ${becauseWords(item.because)}.`);
  }
  if (more) {
    parts.push(
      "The list of findings was cut off, so it is not complete. The merge has to be repaired, or the setting changed.",
    );
  }
  const actions: string[] = [];
  if (lost.length > 0) {
    actions.push("Merge the base again and keep its side, or restore the lines.");
  }
  const byMerge = new Map<string, string[]>();
  for (const item of shown) {
    const list = byMerge.get(item.merge) ?? [];
    list.push(item.path);
    byMerge.set(item.merge, list);
  }
  for (const [merge, paths] of byMerge) actions.push(...commandActions(tag, merge, paths));
  for (const item of unread) actions.push(pasteAction(tag, item.merge, [], true));
  if (unnamed.length > 0 || more) actions.push("Repair the merge, or change the setting.");
  return { why: parts.join(" "), actions };
}

/**
 * The one notice for this head and this set of findings. Any other reason is
 * left as it was. Paths and lines stay in `why` and `actions`, which the
 * notice renderer sends through the outbound guard.
 */
export function lostBaseNotice(
  notice: Notice,
  scan: ScanInput | undefined,
  accepted: readonly AcceptedLoss[],
  head: string,
  tag: string,
): Notice {
  if (!/^base-changes-(?:lost|uncompared)-[0-9a-f]{12}$/u.test(notice.reason)) return notice;
  if (scan?.head !== head || scan.baseChanges === undefined) return notice;
  const items = outstandingOf(scan.baseChanges, accepted);
  if (items.length === 0) return notice;
  return { ...notice, ...lostBaseWords(items, tag) };
}

/** The remark posted once in report mode. Null when nothing outstanding is stored. */
export function lostBaseRemark(
  scan: ScanInput | undefined,
  accepted: readonly AcceptedLoss[],
  head: string,
  tag: string,
): {
  readonly reason: string;
  readonly what: string;
  readonly why: string;
  readonly actions: readonly string[];
} | null {
  if (scan === undefined || scan.head !== head || scan.baseChanges === undefined) return null;
  const verdict = judged(outstandingOf(scan.baseChanges, accepted));
  if (verdict.kind !== "lost" && verdict.kind !== "uncompared") return null;
  const words = lostBaseWords(outstandingOf(scan.baseChanges, accepted), tag);
  return { reason: verdict.reason, what: "This stops nothing.", ...words };
}

/** One parsed command line, or why it is not one. */
export type ParsedAccept =
  | {
      readonly ok: true;
      readonly merge: string;
      readonly paths: readonly string[];
      readonly reason: string;
      /** The bare word `all`, which is not a path. */
      readonly whole: boolean;
    }
  | { readonly ok: false; readonly sentence: string };

/**
 * Where ` -- ` splits the paths from the reason. A separator inside a JSON
 * string is part of a path. An unclosed quote hides every later separator,
 * so the line is refused rather than cut in the middle of a path.
 */
function separatorAt(rest: string): number {
  let quoted = false;
  let index = 0;
  while (index < rest.length) {
    const char = rest.charAt(index);
    if (quoted) {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === '"') quoted = false;
      index += 1;
      continue;
    }
    if (char === '"') {
      quoted = true;
      index += 1;
      continue;
    }
    if (rest.startsWith(" -- ", index)) return index;
    index += 1;
  }
  return -1;
}

/**
 * The words after the tag: a merge commit, paths, then ` -- ` and a reason.
 * A path with a space or a backtick is a JSON string. The bare word `all`
 * is only that word, alone. The separator is read only outside quotes.
 */
export function parseAcceptRest(rest: string): ParsedAccept {
  const at = separatorAt(rest);
  if (at < 0) return { ok: false, sentence: "The command needs a reason after --." };
  const reason = rest.slice(at + 4).trim();
  if (reason === "") return { ok: false, sentence: "The command needs a reason after --." };
  if (reason === REASON_PLACEHOLDER) {
    return {
      ok: false,
      sentence: 'The reason is still the placeholder "the reason in words". Replace it.',
    };
  }
  if (reason.length > MAX_REASON_CHARS) {
    return { ok: false, sentence: "The reason is longer than 500 characters." };
  }
  const tokens = tokensOf(rest.slice(0, at).trim());
  if (tokens === null) return { ok: false, sentence: "A quoted path in the command is not valid." };
  const [merge, ...paths] = tokens;
  if (merge === undefined || paths.length === 0) {
    return { ok: false, sentence: "The command needs a merge commit and a path." };
  }
  if (!HEX.test(merge.text) || merge.quoted) {
    return { ok: false, sentence: "The merge commit must be 7 to 64 hex characters." };
  }
  const bareAll = paths.filter((path) => path.text === "all" && !path.quoted);
  if (bareAll.length > 0 && paths.length !== 1) {
    return {
      ok: false,
      sentence: "The word all stands alone, for a merge that could not be compared.",
    };
  }
  const whole = bareAll.length === 1;
  return {
    ok: true,
    merge: merge.text.toLowerCase(),
    paths: whole ? ["all"] : paths.map((path) => path.text),
    reason,
    whole,
  };
}

interface Token {
  readonly text: string;
  readonly quoted: boolean;
}

/** JSON strings and bare words. Null when a quote does not parse. */
function tokensOf(text: string): Token[] | null {
  const out: Token[] = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/u.test(text.charAt(index))) index += 1;
    if (index >= text.length) break;
    if (text.charAt(index) === '"') {
      let end = index + 1;
      while (end < text.length) {
        if (text.charAt(end) === "\\") {
          end += 2;
          continue;
        }
        if (text.charAt(end) === '"') break;
        end += 1;
      }
      if (end >= text.length || text.charAt(end) !== '"') return null;
      try {
        const value: unknown = JSON.parse(text.slice(index, end + 1));
        if (typeof value !== "string") return null;
        out.push({ text: value, quoted: true });
      } catch {
        return null;
      }
      index = end + 1;
    } else {
      let end = index;
      while (end < text.length && !/\s/u.test(text.charAt(end))) end += 1;
      out.push({ text: text.slice(index, end), quoted: false });
      index = end;
    }
  }
  return out;
}

/** The merges the comparison named, in order, without the cut-off marker. */
function mergesIn(changes: readonly BaseChange[]): string[] {
  const found: string[] = [];
  for (const change of changes) {
    if (change.what === "more" || found.includes(change.merge)) continue;
    found.push(change.merge);
  }
  return found;
}

/**
 * The one merge `token` names, or null. The word `many` means the prefix is
 * shared by more than one merge.
 */
export function resolveMerge(token: string, merges: readonly string[]): string | null {
  const want = token.toLowerCase();
  const exact = merges.filter((merge) => merge.toLowerCase() === want);
  if (exact.length === 1) return exact[0] ?? null;
  const prefixed = merges.filter((merge) => merge.toLowerCase().startsWith(want));
  if (prefixed.length === 1) return prefixed[0] ?? null;
  return prefixed.length === 0 ? null : "many";
}

/** What one command line accepts, or the sentence that refuses it. Nothing is partial. */
export function acceptanceOf(
  changes: readonly BaseChange[],
  request: { readonly merge: string; readonly paths: readonly string[]; readonly whole?: boolean },
):
  | {
      readonly ok: true;
      readonly merge: string;
      readonly paths: readonly string[];
      readonly whole: boolean;
    }
  | { readonly ok: false; readonly sentence: string } {
  const merge = resolveMerge(request.merge, mergesIn(changes));
  if (merge === null) {
    return { ok: false, sentence: `No stored comparison names the merge ${request.merge}.` };
  }
  if (merge === "many") {
    return {
      ok: false,
      sentence: `The merge commit ${request.merge} matches more than one merge.`,
    };
  }
  const lasting = changes.some(
    (change) =>
      change.what === "not-judged" &&
      change.merge === merge &&
      change.because !== "too-long" &&
      !HIDES_LOSS.has(change.because),
  );
  if (request.whole === true) {
    if (!lasting) {
      return {
        ok: false,
        sentence: "The word all is only for a merge that could not be compared.",
      };
    }
    return { ok: true, merge, paths: ["all"], whole: true };
  }
  const lost = changes.flatMap((change) =>
    change.what === "lost" && change.merge === merge ? [change.path] : [],
  );
  const missing = request.paths.filter((path) => !lost.includes(path));
  if (missing.length > 0) {
    const named = missing
      .slice(0, SHOWN)
      .map((path) => quotedPath(path))
      .join(", ");
    return { ok: false, sentence: `No stored finding of merge ${merge} names ${named}.` };
  }
  return { ok: true, merge, paths: request.paths, whole: false };
}

/**
 * Why a second person is required and this account is not one, or null when
 * the account counts. `commits` is `unreadable` when the list could not be
 * read whole. An empty author id, or a merge with no account, does not count.
 */
export function secondPersonSentence(facts: {
  readonly actorId: string;
  readonly authorId: string | undefined;
  readonly commits:
    "unreadable" | readonly { readonly sha: string; readonly accountIds: readonly string[] }[];
  readonly merges: readonly string[];
}): string | null {
  if (facts.authorId === undefined || facts.authorId === "") {
    return "The author of the pull request could not be read, so this command does not count.";
  }
  if (facts.actorId === facts.authorId) {
    return "This command needs somebody other than the author of the pull request.";
  }
  if (facts.commits === "unreadable") {
    return "The commits of the pull request could not be read, so this command does not count.";
  }
  for (const merge of facts.merges) {
    const commit = facts.commits.find((one) => one.sha.toLowerCase() === merge.toLowerCase());
    if (commit === undefined || commit.accountIds.length === 0) {
      return "An author or committer of the merge commit could not be read, so this command does not count.";
    }
    if (commit.accountIds.includes(facts.actorId)) {
      return "This command needs somebody other than an author or committer of the merge commit.";
    }
  }
  return null;
}
