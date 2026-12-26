import { surelySameAccount } from "../forge/types.js";
import type { IsoTime } from "../forge/types.js";
import { holdMarks } from "../util/holdTag.js";
import { mentionsTag } from "../util/tags.js";

import { authorize } from "./matrix.js";
import { isBotIdentity, resolveRole } from "./roles.js";
import type {
  Account,
  Action,
  Decision,
  DenyReason,
  EditState,
  EditedCommandPolicy,
  PermissionMatrix,
  Readable,
  Role,
  RoleFacts,
  RoleSources,
} from "./types.js";

/** The parts of a comment the command rules read. */
export interface CommandComment {
  /** The forge's id for the comment. */
  readonly id: string;
  readonly author: Account;
  /** Untrusted text. Only searched for the tag; never interpreted otherwise. */
  readonly body: string;
  readonly createdAt: IsoTime;
  /** What is known about edits. `unknown` is treated as edited by an unknown party. */
  readonly edit: EditState;
  /** True when the forge shows the comment as hidden or minimised. */
  readonly minimized?: boolean;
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
  /**
   * For `hold` only: tags that count in every form a hold may take, not only
   * at the start of a line. A hold that is missed lets a pull request merge.
   */
  readonly holdTags?: readonly string[];
  readonly comment: CommandComment;
  /** Facts for the comment author's role, read immediately before this call. */
  readonly authorFacts: RoleFacts;
  /**
   * Facts for the last editor's role, read immediately before this call.
   * Needed only when the comment was edited by another account under
   * `trusted-editor`; null means they were not read, which refuses.
   */
  readonly editorFacts: RoleFacts | null;
  /** When the pull request's current opt-in began; null when it is not opted in. */
  readonly optIn: Readable<{ readonly at: IsoTime } | null>;
  readonly policy: CommandPolicy;
}

/**
 * Actions that only stop. They are read widely, because one that is missed
 * lets a pull request go on: they count from any text of an author with the
 * role, also a changed or hidden one, and whenever it was written.
 */
const STOPS: readonly Action[] = ["hold", "consent.off"];

/** Actions that count whatever the opt-in is. Two create it, the others only stop. */
const ANY_TIME: readonly Action[] = ["opt-in", "consent.on", ...STOPS];

function deny(action: Action, role: Role, reason: DenyReason): Decision {
  return { allowed: false, action, role, reason };
}

/**
 * Decides whether a comment is a command that counts. Pure. This is the one
 * command-trust predicate: no other module decides whether comment text is a
 * command.
 *
 * A command counts only if all of these hold, and every doubt is a refusal:
 * the tag opens a line outside any quote or code block; the comment is not
 * hidden; its author is not a bot or a listed bot identity; the forge
 * positively reports that it was never edited (or, under `trusted-editor`,
 * names a last editor who is not a bot and holds the role too); the author
 * holds the action's minimum role now; and the comment was created after the
 * pull request's current opt-in. For an action that only stops, the tag, the
 * author and the role decide alone.
 *
 * Invariants: an account with role `none` is refused for every action, so an
 * outsider's comment causes no work; a comment whose edit history is unknown
 * is refused under every policy; accounts are told apart by id, never login.
 */
export function authorizeCommand(request: CommandRequest): Decision {
  const { action, comment, policy } = request;
  const { sources, matrix } = policy;

  const holds = action === "hold" ? (request.holdTags ?? []) : [];
  const given =
    mentionsTag(comment.body, request.tag) ||
    holds.some((tag) => holdMarks(comment.body, tag).length > 0);
  if (!given) return deny(action, "none", "not-a-command");
  const stops = STOPS.includes(action);
  if (comment.minimized === true && !stops) return deny(action, "none", "not-a-command");
  if (isBotIdentity(comment.author, sources)) return deny(action, "none", "bot-actor");

  const author = resolveRole(comment.author, sources, request.authorFacts);
  const role = author.role;

  const createdAt = Date.parse(comment.createdAt);
  if (Number.isNaN(createdAt) && !stops) return deny(action, role, "bad-timestamp");

  const edit = comment.edit;
  if (stops) {
    // Who changed the text last does not matter here.
  } else if (edit.kind === "edited") {
    if (policy.edited !== "trusted-editor") return deny(action, role, "edited");
    if (isBotIdentity(edit.editor, sources)) return deny(action, role, "editor-not-authorized");
    const facts = surelySameAccount(edit.editor, comment.author)
      ? request.authorFacts
      : request.editorFacts;
    if (facts === null) return deny(action, role, "editor-unreadable");
    const editorRole = resolveRole(edit.editor, sources, facts);
    if (!authorize(action, editorRole.role, matrix).allowed) {
      return deny(
        action,
        role,
        editorRole.unreadable.length > 0 ? "editor-unreadable" : "editor-not-authorized",
      );
    }
  } else if (edit.kind !== "never-edited") {
    return deny(action, role, "editor-unreadable");
  }

  const byRole = authorize(action, role, matrix);
  if (!byRole.allowed) {
    return deny(action, role, author.unreadable.length > 0 ? "role-unreadable" : "role-too-low");
  }

  if (!ANY_TIME.includes(action)) {
    if (!request.optIn.ok) return deny(action, role, "opt-in-unreadable");
    if (request.optIn.value === null) return deny(action, role, "not-opted-in");
    const optedInAt = Date.parse(request.optIn.value.at);
    if (Number.isNaN(optedInAt)) return deny(action, role, "bad-timestamp");
    if (createdAt <= optedInAt) return deny(action, role, "before-opt-in");
  }
  return byRole;
}
