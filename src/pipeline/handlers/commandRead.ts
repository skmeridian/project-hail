import { authorizeCommand } from "../../authz/command.js";
import type { CommandRequest } from "../../authz/command.js";
import { readRoleFacts } from "../../authz/roleReader.js";
import { editStateOf } from "../../authz/types.js";
import type { Action, Decision, EditState, RoleFacts } from "../../authz/types.js";
import type { Comment } from "../../forge/types.js";
import { mentionsTag } from "../../util/tags.js";

import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import type { CommandTagSet } from "./deps.js";
import { asksToHold, holdTagsOf } from "./holds.js";

/**
 * Which commands a comment carries, and whether they count. The handler of a
 * comment event and the gate's look at comments nobody handled yet both ask
 * here, so the two never judge one comment differently.
 */

/** A command a human can give in a comment. */
export type CommandName = keyof CommandTagSet;

/**
 * The order commands in one comment run in. Stopping comes first and ends the
 * comment: a text that says both "off" and "fix" means off.
 */
export const COMMAND_ORDER: readonly CommandName[] = [
  "off",
  "hold",
  "unhold",
  "clearReview",
  "acceptBaseLoss",
  "on",
  "approve",
  "extend",
  "retry",
  "review",
  "fix",
];

/** The permission each command needs. `extend` raises a limit, so it has a permission of its own, never lower than `maintainer`. */
export const COMMAND_ACTIONS: Readonly<Record<CommandName, Action>> = {
  off: "consent.off",
  hold: "hold",
  unhold: "unhold",
  clearReview: "unhold",
  acceptBaseLoss: "accept-base-loss",
  on: "consent.on",
  approve: "approve-merge",
  extend: "extend",
  retry: "retry",
  review: "command.review",
  fix: "command.fix",
};

/**
 * The commands a comment names, in the order they run. Whether one counts is
 * for {@link judgeCommand}. Pure.
 *
 * Invariant: `on` is a command only where a command gives consent, or while a
 * stop by `off` is there for it to lift (`stopped`). Under a label or a
 * request it opts nothing in, so it must start nothing either. `off` is heard
 * in every kind of consent, because it only stops.
 */
export function commandsIn(
  body: string,
  settings: Pick<Scope["settings"], "consent" | "holdMarkers" | "tags">,
  stopped = false,
): CommandName[] {
  return COMMAND_ORDER.filter((name) => {
    if (name === "hold") return asksToHold(body, settings);
    if (name === "on" && settings.consent.mode !== "command" && !stopped) return false;
    return mentionsTag(body, settings.tags[name]);
  });
}

/**
 * What is known about edits to a comment. `never-edited` only on a positive
 * statement from the forge: its `edited: false` with no editor named, or
 * equal timestamps. Everything else is as `editStateOf` reads it.
 */
export function editOf(comment: Comment): EditState {
  const editor = comment.lastEditor;
  if (comment.edited === false && (editor === undefined || editor === null)) {
    return { kind: "never-edited" };
  }
  return editStateOf(comment);
}

/** What the roles of a comment's author and last editor rest on, read now. */
export interface CommandFacts {
  readonly authorFacts: RoleFacts;
  /** Null when no editor's role is needed. */
  readonly editorFacts: RoleFacts | null;
}

/** Reads the role facts that {@link judgeCommand} needs. A read that fails is an unreadable fact. */
export async function commandFacts(
  scope: Pick<Scope, "permissions" | "repo" | "settings">,
  comment: Comment,
): Promise<CommandFacts> {
  const { permissions: lookup, repo, settings } = scope;
  const { sources, edited } = settings.authz;
  const actor = accountOf(comment.author);
  const authorFacts = await readRoleFacts(lookup, sources, { actor, repo });
  const edit = editOf(comment);
  const editorFacts =
    edit.kind === "edited" && edited === "trusted-editor"
      ? await readRoleFacts(lookup, sources, { actor: edit.editor, repo })
      : null;
  return { authorFacts, editorFacts };
}

/**
 * Whose roles decide about a comment, as a key to read them once per account.
 * Null when the author or the editor has no id: nothing shows that two such
 * accounts are one, so what is known about them is never shared. Pure.
 */
function accountsOf(comment: Comment): string | null {
  const author = accountOf(comment.author).id;
  const edit = editOf(comment);
  if (edit.kind !== "edited") return author === "" ? null : JSON.stringify([author]);
  return author === "" || edit.editor.id === "" ? null : JSON.stringify([author, edit.editor.id]);
}

/** {@link commandFacts} for several comments, read once per account. */
export function commandFactsReader(
  scope: Pick<Scope, "permissions" | "repo" | "settings">,
): (comment: Comment) => Promise<CommandFacts> {
  const known = new Map<string, CommandFacts>();
  return async (comment) => {
    const who = accountsOf(comment);
    const facts =
      (who === null ? undefined : known.get(who)) ?? (await commandFacts(scope, comment));
    if (who !== null) known.set(who, facts);
    return facts;
  };
}

/** Whether one command of a comment counts, by `authorizeCommand`. Pure. */
export function judgeCommand(
  name: CommandName,
  comment: Comment,
  facts: CommandFacts,
  optIn: CommandRequest["optIn"],
  settings: Pick<Scope["settings"], "authz" | "holdMarkers" | "tags">,
): Decision {
  return authorizeCommand({
    action: COMMAND_ACTIONS[name],
    tag: settings.tags[name],
    holdTags: holdTagsOf(settings),
    comment: {
      id: comment.id,
      author: accountOf(comment.author),
      body: comment.body,
      createdAt: comment.createdAt,
      edit: editOf(comment),
      ...(comment.minimized === undefined ? {} : { minimized: comment.minimized }),
    },
    ...facts,
    optIn,
    policy: settings.authz,
  });
}
