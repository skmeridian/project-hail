/**
 * Authorization contracts: the one place that answers "may this actor do
 * this action now?". Everything here is deny by default. A role is granted
 * only by a source that was positively read; an unreadable source grants
 * nothing, and an action no rule allows is refused.
 */
import type { IsoTime, RepoRef } from "../forge/types.js";

/**
 * A value read at the point of use, or the reason it could not be read.
 * Structurally the same as the pipeline's `Readable`, so a snapshot field can
 * be passed straight in; declared here because this module may not depend on
 * the pipeline. An unreadable value never counts in the actor's favour.
 */
export type Readable<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly why: "unreadable" | "rate-limited"; readonly detail?: string };

/**
 * An account on the forge, identified by the forge's stable account id.
 *
 * Every authorization rule keys on `id` and none on `login`: a login can be
 * renamed, and a deleted login can be registered again by someone else, so a
 * login proves nothing about who the account is. `login` is kept for people
 * to read in notices, logs and audit rows only. An account whose id the
 * adapter cannot supply has the empty id, which matches nothing and holds no
 * role.
 */
export interface Account {
  /** The forge's immutable account id, as an opaque string. Compared exactly. */
  readonly id: string;
  /** The current login. For display; it never grants anything. */
  readonly login: string;
  /** True when the forge marks the account as a bot, app or service account. */
  readonly isBot?: boolean;
}

/**
 * What an account may do, lowest to highest: `none` (nothing), `contributor`
 * (a known author), `maintainer` (may opt pull requests in and command the
 * bot), `operator` (runs the installation). A higher role includes the lower.
 */
export type Role = "none" | "contributor" | "maintainer" | "operator";

/** Roles in ascending order of privilege. */
export const ROLES: readonly Role[] = ["none", "contributor", "maintainer", "operator"];

/**
 * The forge's own permission level for an account on a repository,
 * normalised. Adapters map their native levels onto these; an account with
 * no access is `none`.
 */
export type ForgePermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/**
 * Optional forge capability (`permissionLookup`): live reads of what the
 * forge itself says about an account. Adapters adopt it later; without it the
 * forge-permission and team sources grant nothing.
 *
 * Implementations answer for the account with the given `id`. Where the
 * forge's API is addressed by login, the adapter must confirm that the login
 * still belongs to that id and throw when it does not; it never answers from
 * a display name, an e-mail address or an "author association" string.
 */
export interface PermissionLookup {
  /** The account's permission on the repository, read live. Throws when it cannot be read. */
  permissionOf(repo: RepoRef, account: Account): Promise<ForgePermission>;
  /** Whether the account is a member of the team or group, read live. Throws when it cannot be read. */
  isTeamMember?(repo: RepoRef, team: string, account: Account): Promise<boolean>;
}

/** Everything a human can make Hail do. Each has a minimum role in the {@link PermissionMatrix}. */
export type Action =
  | "opt-in"
  | "command.review"
  | "command.fix"
  | "consent.on"
  | "consent.off"
  | "hold"
  | "unhold"
  | "retry"
  | "extend"
  | "approve-merge"
  | "override-finding"
  | "waive"
  | "change-budget"
  | "resume-breaker";

/** Every action, for exhaustive tables and validation. */
export const ACTIONS: readonly Action[] = [
  "opt-in",
  "command.review",
  "command.fix",
  "consent.on",
  "consent.off",
  "hold",
  "unhold",
  "retry",
  "extend",
  "approve-merge",
  "override-finding",
  "waive",
  "change-budget",
  "resume-breaker",
];

/** The minimum role for each action. `none` is not a legal minimum: no action is open to everyone. */
export type PermissionMatrix = Readonly<Record<Action, Exclude<Role, "none">>>;

/** A team or group whose members hold a role. */
export interface TeamGrant {
  readonly team: string;
  readonly role: Exclude<Role, "none">;
}

/**
 * Where roles come from, already resolved for one repository (installation
 * defaults with the repository's overrides applied by the configuration
 * module). The defaults grant nothing to anyone.
 */
export interface RoleSources {
  /** Explicit account ids per role. Ids, not logins: see {@link Account}. */
  readonly users: Readonly<Record<Exclude<Role, "none">, readonly string[]>>;
  /** Account ids that never hold a role, whatever another source says. */
  readonly blocked: readonly string[];
  /**
   * Account ids whose text is never a command: Hail's own account, the human
   * account it posts as where it has one, and other bots. An account the
   * forge marks as a bot is treated the same without being listed.
   */
  readonly botIds: readonly string[];
  /**
   * The logins of those accounts, where they are configured. The one use of a
   * login here, and it only takes away: a match has no role.
   */
  readonly botLogins?: readonly string[];
  /** Role per forge permission level, or null when the forge permission is not a source. */
  readonly forgePermission: Readonly<Record<ForgePermission, Role>> | null;
  /** Teams or groups that grant a role. Empty: team membership is not a source. */
  readonly teams: readonly TeamGrant[];
}

/** One live read of a team membership. */
export interface TeamMembershipRead {
  readonly team: string;
  readonly member: Readable<boolean>;
}

/** The live facts role resolution uses, read immediately before the decision. */
export interface RoleFacts {
  /** The forge permission, or null when that source is off or the forge has no lookup. */
  readonly forgePermission: Readable<ForgePermission> | null;
  /** One entry per configured team that was looked up. A configured team with no entry grants nothing. */
  readonly teams: readonly TeamMembershipRead[];
}

/** Which source granted the resolved role. */
export type RoleSource = "explicit" | "forge-permission" | "team" | "blocked" | "bot" | "none";

/** The result of role resolution, with enough detail for an audit row. */
export interface RoleResolution {
  readonly role: Role;
  readonly source: RoleSource;
  /** Sources that could not be read and therefore granted nothing. */
  readonly unreadable: readonly ("forge-permission" | "team")[];
}

/** Why an action was refused. Stable codes: they appear in audit rows, logs and metrics. */
export type DenyReason =
  | "role-too-low"
  | "role-unreadable"
  | "bot-actor"
  | "not-a-command"
  | "edited"
  | "editor-unreadable"
  | "editor-not-authorized"
  | "not-opted-in"
  | "opt-in-unreadable"
  | "before-opt-in"
  | "bad-timestamp"
  | "fork-policy"
  | "rate-limited"
  | "rate-unreadable";

/** The answer to "may this actor do this action now?". */
export type Decision =
  | { readonly allowed: true; readonly action: Action; readonly role: Role }
  | {
      readonly allowed: false;
      readonly action: Action;
      readonly role: Role;
      readonly reason: DenyReason;
    };

/** How a comment edited after it was posted is treated as a command. */
export type EditedCommandPolicy = "ignore" | "trusted-editor";

/** How pull requests from forks and from authors without a role are treated. Never automatic. */
export type OutsidePrPolicy = "ignore" | "review-only-after-maintainer-opt-in";

/** The account an authorization question is about, with the repository it is asked for. */
export interface Subject {
  readonly actor: Account;
  readonly repo: RepoRef;
}

/**
 * What is known about edits to a comment. Three states on purpose, so "the
 * forge did not say" can never be read as "nobody edited it".
 *
 * - `never-edited`: the forge positively reports no edit.
 * - `edited`: the forge names the account that last edited it.
 * - `unknown`: anything else. The comment may have been edited by an unknown
 *   party, and is treated that way.
 */
export type EditState =
  | { readonly kind: "never-edited" }
  | { readonly kind: "edited"; readonly editor: Account }
  | { readonly kind: "unknown" };

/**
 * Derives the {@link EditState} from the fields a forge comment carries.
 *
 * Invariant (fail closed): `never-edited` is returned only when the update
 * time is present and equal to the creation time and no editor is named. A
 * missing or unparseable time, an edit with no named editor, and an editor
 * without an account id are all `unknown`.
 */
export function editStateOf(comment: {
  readonly createdAt: IsoTime;
  readonly updatedAt?: IsoTime | undefined;
  readonly lastEditor?:
    { readonly login: string; readonly id?: string; readonly isBot?: boolean } | null | undefined;
}): EditState {
  const editor = comment.lastEditor;
  if (editor !== undefined && editor !== null) {
    if (editor.id === undefined || editor.id === "") return { kind: "unknown" };
    return {
      kind: "edited",
      editor: {
        id: editor.id,
        login: editor.login,
        ...(editor.isBot === undefined ? {} : { isBot: editor.isBot }),
      },
    };
  }
  if (comment.updatedAt === undefined) return { kind: "unknown" };
  const created = Date.parse(comment.createdAt);
  const updated = Date.parse(comment.updatedAt);
  if (Number.isNaN(created) || Number.isNaN(updated)) return { kind: "unknown" };
  return created === updated ? { kind: "never-edited" } : { kind: "unknown" };
}
