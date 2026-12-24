import { HostError } from "../types.js";
import type { Actor, CheckRun, Comment, PrState } from "../types.js";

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

/**
 * Maps an account. Bitbucket Cloud has no unique user name any more, so the
 * login is the account UUID in the braces Bitbucket uses: it is the one stable,
 * unique identifier, and allowlists must name it. Display names and nicknames
 * are neither unique nor stable and are never used for identity.
 */
export function toActor(value: unknown, what: string): Actor {
  const account = needRecord(value, what);
  const login = asString(account["uuid"]) ?? asString(account["account_id"]);
  if (login === null || login === "") throw unexpected(`${what} has no uuid`);
  const type = asString(account["type"]);
  if (type === "app_user") return { login, isBot: true };
  if (type === "user") return { login, isBot: false };
  return { login };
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

/** Maps a pull request comment to a conversation comment. */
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
 * Maps a build status to a check. The check name is the status `key`: the
 * documentation calls it the identifier that distinguishes one status from
 * another on the same commit, while `name` identifies a single build.
 * An undocumented state is `unknown`, which is never success.
 */
export function toCheckRun(raw: Wire): CheckRun {
  const name = needString(raw["key"], "commitstatus.key");
  const url = asString(raw["url"]);
  const updated = asString(raw["updated_on"]);
  const extras = url === null || url === "" ? {} : { url };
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
