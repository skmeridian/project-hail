import type { Actor, IsoTime } from "../forge/types.js";
import { mentionsTag } from "../util/tags.js";

import { authorize } from "./matrix.js";
import { isBotIdentity, loginListed, resolveRole } from "./roles.js";
import type {
  Action,
  Decision,
  DenyReason,
  EditedCommandPolicy,
  PermissionMatrix,
  Readable,
  Role,
  RoleFacts,
  RoleSources,
} from "./types.js";

/** The parts of a comment the command rules read. A forge `Comment` fits. */
export interface CommandComment {
  readonly author: Actor;
  /** Untrusted text. Only searched for the tag; never interpreted otherwise. */
  readonly body: string;
  readonly createdAt: IsoTime;
  /** Last change, when the forge reports one. Later than `createdAt` means the comment was edited. */
  readonly updatedAt?: IsoTime;
  /** True when the forge shows the comment as hidden or minimised. */
  readonly minimized?: boolean;
}

/** Who last edited a comment, with the facts for that account's role read now. */
export interface CommandEditor {
  readonly actor: Actor;
  readonly facts: RoleFacts;
}

/** The authorization settings for one repository. */
export interface CommandPolicy {
  readonly sources: RoleSources;
  readonly matrix: PermissionMatrix;
  /** Default `ignore`: an edited comment is never a command. */
  readonly edited: EditedCommandPolicy;
}

/** Everything {@link authorizeCommand} decides from. All of it is read at act time, not at comment time. */
export interface CommandRequest {
  readonly action: Action;
  /** The configured tag for the action, for example `bot:fix`. */
  readonly tag: string;
  readonly comment: CommandComment;
  /** Facts for the comment author's role, read immediately before this call. */
  readonly authorFacts: RoleFacts;
  /** The comment's last editor: null when the forge says nobody edited it; unreadable when it cannot say. */
  readonly lastEditor: Readable<CommandEditor | null>;
  /** When the pull request's current opt-in began; null when it is not opted in. */
  readonly optIn: Readable<{ readonly at: IsoTime } | null>;
  readonly policy: CommandPolicy;
}

/** Actions that create the opt-in and so cannot be required to come after it. */
const STARTS_CONSENT: readonly Action[] = ["opt-in", "consent.on"];

function deny(action: Action, role: Role, reason: DenyReason): Decision {
  return { allowed: false, action, role, reason };
}

function sameLogin(a: string, b: string, caseSensitive: boolean): boolean {
  return loginListed(a, [b], caseSensitive);
}

/**
 * Decides whether a comment is a command that counts. Pure.
 *
 * A command counts only if all of these hold, and every doubt is a refusal:
 * the tag opens a line outside any quote or code block; the comment is not
 * hidden; its author is not a bot or a listed bot identity; it was not
 * edited (or, under `trusted-editor`, its last editor is readable, is not a
 * bot and holds the role too); the author holds the action's minimum role
 * now; and the comment was created after the pull request's current opt-in.
 *
 * Invariant: an account with role `none` is refused for every action, so an
 * outsider's comment causes no work.
 */
export function authorizeCommand(request: CommandRequest): Decision {
  const { action, comment, policy } = request;
  const { sources, matrix } = policy;

  if (!mentionsTag(comment.body, request.tag)) return deny(action, "none", "not-a-command");
  if (comment.minimized === true) return deny(action, "none", "not-a-command");
  if (isBotIdentity(comment.author, sources)) return deny(action, "none", "bot-actor");

  const author = resolveRole(comment.author, sources, request.authorFacts);
  const role = author.role;

  const createdAt = Date.parse(comment.createdAt);
  const updatedAt = comment.updatedAt === undefined ? createdAt : Date.parse(comment.updatedAt);
  if (Number.isNaN(createdAt) || Number.isNaN(updatedAt))
    return deny(action, role, "bad-timestamp");

  const editor = request.lastEditor;
  const editedByAnother =
    editor.ok &&
    editor.value !== null &&
    !sameLogin(editor.value.actor.login, comment.author.login, sources.caseSensitiveLogins);
  if (updatedAt > createdAt || editedByAnother) {
    if (policy.edited !== "trusted-editor") return deny(action, role, "edited");
    if (!editor.ok || editor.value === null) return deny(action, role, "editor-unreadable");
    if (isBotIdentity(editor.value.actor, sources)) {
      return deny(action, role, "editor-not-authorized");
    }
    const editorRole = resolveRole(editor.value.actor, sources, editor.value.facts);
    if (!authorize(action, editorRole.role, matrix).allowed) {
      return deny(
        action,
        role,
        editorRole.unreadable.length > 0 ? "editor-unreadable" : "editor-not-authorized",
      );
    }
  }

  const byRole = authorize(action, role, matrix);
  if (!byRole.allowed) {
    return deny(action, role, author.unreadable.length > 0 ? "role-unreadable" : "role-too-low");
  }

  if (!STARTS_CONSENT.includes(action)) {
    if (!request.optIn.ok) return deny(action, role, "opt-in-unreadable");
    if (request.optIn.value === null) return deny(action, role, "not-opted-in");
    const optedInAt = Date.parse(request.optIn.value.at);
    if (Number.isNaN(optedInAt)) return deny(action, role, "bad-timestamp");
    if (createdAt <= optedInAt) return deny(action, role, "before-opt-in");
  }
  return byRole;
}
