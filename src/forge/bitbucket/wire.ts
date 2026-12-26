import { HostError } from "../types.js";
import type { Actor, CheckRun, Comment, PrState } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";

/** A JSON object as it came off the wire: nothing about it is trusted until narrowed. */
export type Wire = Readonly<Record<string, unknown>>;

/** Narrows to an object, or null. Arrays are not objects here. */
export function asRecord(value: unknown): Wire | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Wire)
    : null;
}

/** Narrows to a string, or null. */
export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Reads a nested value by keys; null as soon as a step is not an object. */
export function dig(value: unknown, ...keys: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    const record = asRecord(current);
    if (record === null) return null;
    current = record[key];
  }
  return current ?? null;
}

/** Reads a nested string, or null. */
export function digString(value: unknown, ...keys: readonly string[]): string | null {
  return asString(dig(value, ...keys));
}

/** The error for a body that is not what Bitbucket documents. Never carries the body itself. */
export function unexpected(what: string): HostError {
  return new HostError("validation", `bitbucket: unexpected shape, ${what}`);
}

/** A required object, or a `validation` error naming what was missing. */
export function needRecord(value: unknown, what: string): Wire {
  const record = asRecord(value);
  if (record === null) throw unexpected(`${what} is not an object`);
  return record;
}

/** A required non-empty string, or a `validation` error naming what was missing. */
export function needString(value: unknown, what: string): string {
  const text = asString(value);
  if (text === null || text === "") throw unexpected(`${what} is missing`);
  return text;
}

/** A required positive integer id, or a `validation` error. */
export function needId(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw unexpected(`${what} is not a positive integer`);
  }
  return value;
}

/** A UUID without braces, in any case. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * The stable account id (`Actor.id`) for an account UUID: lower case, no
 * braces, so one account has exactly one spelling in role lists. Undefined
 * for anything that is not a UUID; an account without an id holds no role.
 */
export function accountIdOf(uuid: string | null): string | undefined {
  if (uuid === null) return undefined;
  const bare = bareUuid(uuid);
  return UUID_RE.test(bare) ? bare : undefined;
}

/**
 * Maps an account. Bitbucket Cloud has no unique user name any more, so the
 * login is the account UUID in the braces Bitbucket uses: it is the one stable,
 * unique identifier, and allowlists must name it. Display names and nicknames
 * are neither unique nor stable and are never used for identity.
 *
 * `id` is the same UUID in canonical form (see {@link accountIdOf}). It is
 * set only from `uuid`, the one identifier every account object documents;
 * an account that reports only an `account_id` gets a login and no id.
 */
export function toActor(value: unknown, what: string): Actor {
  const account = needRecord(value, what);
  const uuid = asString(account["uuid"]);
  const login = uuid ?? asString(account["account_id"]);
  if (login === null || login === "") throw unexpected(`${what} has no uuid`);
  const accountId = accountIdOf(uuid);
  const id = accountId === undefined ? {} : { id: accountId };
  const type = asString(account["type"]);
  if (type === "app_user") return { login, ...id, isBot: true };
  if (type === "user") return { login, ...id, isBot: false };
  return { login, ...id };
}

/** An account, or null when the field is absent (a deleted account). */
export function toActorOrNull(value: unknown, what: string): Actor | null {
  return asRecord(value) === null ? null : toActor(value, what);
}

/** Canonical form of an account UUID for comparison and keys: lower case, no braces. */
export function bareUuid(uuid: string): string {
  return uuid.replace(/^\{|\}$/gu, "").toLowerCase();
}

/** Maps the pull request state. `SUPERSEDED` and `DECLINED` are both closed without merging. */
export function toPrState(value: unknown): PrState {
  switch (value) {
    case "OPEN":
      return "open";
    case "MERGED":
      return "merged";
    case "DECLINED":
    case "SUPERSEDED":
      return "closed";
    default:
      throw unexpected("pull request state is not a documented value");
  }
}

/**
 * Maps a pull request comment to a conversation comment. The API has no edit
 * flag and names no editor, only `updated_on`; a comment without it is in an
 * unknown edit state and is never a command.
 */
export function toComment(raw: Wire): Comment {
  const author = toActorOrNull(raw["user"], "comment.user");
  const updatedAt = asString(raw["updated_on"]);
  return {
    id: String(needId(raw["id"], "comment.id")),
    // A comment whose author is gone must not look like it came from anyone trusted.
    author: author ?? { login: "" },
    body: digString(raw, "content", "raw") ?? "",
    createdAt: needString(raw["created_on"], "comment.created_on"),
    ...(updatedAt === null ? {} : { updatedAt }),
  };
}

/**
 * The commit a build status says it is for: the last path segment of its
 * `links.commit.href` when that is a full commit id. Undefined otherwise, and
 * the check is then never current: the commit that was asked about is not
 * substituted for one the status does not name.
 */
export function statusCommitOf(raw: Wire): string | undefined {
  const href = digString(raw, "links", "commit", "href");
  if (href === null) return undefined;
  const path = href.split(/[?#]/u)[0] ?? "";
  const last = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return isFullCommitId(last) ? last : undefined;
}

/**
 * Maps a build status to a check. The check name is the status `key`: the
 * documentation calls it the identifier that distinguishes one status from
 * another on the same commit, while `name` identifies a single build.
 * An undocumented state is `unknown`, which is never success.
 *
 * `headSha` is the commit the status itself links to. No `sourceId` is set:
 * the API does not say which account or integration posted a status, and a
 * producer identity is never invented from the `key`, which the poster chooses.
 */
export function toCheckRun(raw: Wire): CheckRun {
  const name = needString(raw["key"], "commitstatus.key");
  const url = asString(raw["url"]);
  const updated = asString(raw["updated_on"]);
  const headSha = statusCommitOf(raw);
  const createdAt = asString(raw["created_on"]);
  const extras = {
    ...(url === null || url === "" ? {} : { url }),
    ...(headSha === undefined ? {} : { headSha }),
    ...(createdAt === null ? {} : { createdAt }),
  };
  const state = asString(raw["state"]);
  if (state === "INPROGRESS") return { name, status: "in_progress", ...extras };
  const conclusion =
    state === "SUCCESSFUL"
      ? "success"
      : state === "FAILED"
        ? "failure"
        : state === "STOPPED"
          ? "cancelled"
          : "unknown";
  return {
    name,
    status: "completed",
    conclusion,
    ...extras,
    ...(updated === null ? {} : { completedAt: updated }),
  };
}
