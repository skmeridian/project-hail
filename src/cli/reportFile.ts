/**
 * The bug-report file. Pure: it copies only what this file allowlists.
 * It never rewrites a string it was given, so a secret that a caller put in
 * a sentence stays there. Identifiers are replaced before they are copied,
 * by a placeholder assigned the first time that identifier is seen.
 */
import { EVENT_NAME } from "../core/log.js";
import { FULL_COMMIT_ID } from "../util/commitId.js";
import { toJsonSchema } from "../config/jsonSchema.js";
import type { Check, SubjectKind } from "./doctor.js";

/** How many trailing log lines a report counts. */
export const LOG_TAIL = 2000;

/** A version this program would print. Anything else is `unreadable`. */
const VERSION_TEXT = new RegExp(
  `^[0-9]+\\.[0-9]+\\.[0-9]+ \\((?:${FULL_COMMIT_ID}|unknown)(?:\\+changed)?\\)$`,
  "u",
);

const OS = new Set(["linux", "darwin", "win32", "freebsd", "openbsd", "aix", "sunos", "android"]);
const ARCH = new Set(["x64", "arm64", "arm", "ia32", "ppc64", "s390x"]);
const NODE = /^\d+\.\d+\.\d+$/u;

/** A schema key. Anything else is someone's name for a thing, and is a placeholder. */
const KEY_OK = /^[a-z][a-z0-9_]{0,40}$/u;
const USER_KIND: Readonly<Record<string, SubjectKind>> = {
  repos: "repo",
  forges: "forge",
  agents: "agent",
  reviewers: "id",
  accounts: "id",
};

const PROVIDER = new Set(["aws", "azure", "google", "vault"]);

function recordParents(): ReadonlySet<string> {
  const root = toJsonSchema();
  const defs = root["$defs"] as Record<string, unknown> | undefined;
  const found = new Set<string>();
  const seen = new Set<unknown>();
  const walk = (value: unknown, property: string | null): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    const node = value as Record<string, unknown>;
    const additional = node["additionalProperties"];
    if (
      (additional === true || (typeof additional === "object" && additional !== null)) &&
      property !== null
    ) {
      found.add(property);
    }
    const ref = node["$ref"];
    if (typeof ref === "string" && defs !== undefined) {
      const name = ref.slice(ref.lastIndexOf("/") + 1);
      walk(defs[name], property);
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "$defs" || key === "additionalProperties") continue;
      if (key === "properties" && typeof child === "object" && child !== null) {
        for (const [name, schema] of Object.entries(child)) walk(schema, name);
      } else if (Array.isArray(child)) {
        for (const item of child) walk(item, property);
      } else {
        walk(child, property);
      }
    }
  };
  walk(root, null);
  return found;
}

const RECORD_PARENTS = recordParents();

/** A JSON value that holds types and schema keys, never a configured value. */
export type Shape = string | readonly Shape[] | { readonly [key: string]: Shape };

/** What the recent log contributed. A string is a fixed note, not a line of the log. */
export type LogReport =
  | "no file log is configured"
  | "the log file could not be read"
  | "the configuration did not load, so the log was not read"
  | {
      readonly lines: number;
      readonly events: Readonly<Record<string, number>>;
      readonly unparsed: number;
    };

/** Where the log text came from. `text` is counted and then dropped. */
export type LogInput =
  | { readonly kind: "skipped" }
  | { readonly kind: "none" }
  | { readonly kind: "unread" }
  | { readonly kind: "text"; readonly text: string };

/** One report. `hailReport` is the shape of this file. */
export interface ReportDocument {
  readonly hailReport: 1;
  readonly version: string;
  readonly platform: { readonly os: string; readonly arch: string; readonly node: string };
  readonly doctor: readonly {
    readonly id: string;
    readonly level: string;
    readonly detail: string;
    readonly about: readonly string[];
  }[];
  readonly log: LogReport;
  readonly configShape: Shape;
}

/** Remembers the placeholder of each identifier, in the order it was first seen. */
export class PlaceholderBook {
  private readonly seen = new Map<string, string>();
  private readonly counts = new Map<string, number>();

  /** The same kind and value always return the same placeholder. */
  place(kind: SubjectKind, value: string): string {
    const key = `${kind}\u0000${value}`;
    const known = this.seen.get(key);
    if (known !== undefined) return known;
    const next = (this.counts.get(kind) ?? 0) + 1;
    this.counts.set(kind, next);
    const name = `${kind}-${String(next)}`;
    this.seen.set(key, name);
    return name;
  }
}

/** The version, or `unreadable` when it is not the shape `hail --version` prints. */
export function reportVersion(version: string): string {
  return VERSION_TEXT.test(version) ? version : "unreadable";
}

/** Platform tokens, or `other` when one is not in the list this file knows. */
export function reportPlatform(
  os: string,
  arch: string,
  node: string,
): { readonly os: string; readonly arch: string; readonly node: string } {
  return {
    os: OS.has(os) ? os : "other",
    arch: ARCH.has(arch) ? arch : "other",
    node: NODE.test(node) ? node : "other",
  };
}

/** Counts allowlisted event names in the last {@link LOG_TAIL} non-empty lines. Other text is only a count. */
export function countEvents(text: string): {
  readonly lines: number;
  readonly events: Readonly<Record<string, number>>;
  readonly unparsed: number;
} {
  const lines = text.split(/\r?\n/u).filter((line) => line.length > 0);
  const tail = lines.length > LOG_TAIL ? lines.slice(lines.length - LOG_TAIL) : lines;
  const counts = new Map<string, number>();
  let unparsed = 0;
  for (const line of tail) {
    const name = eventName(line);
    if (name === null) {
      unparsed += 1;
      continue;
    }
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const events: Record<string, number> = {};
  for (const name of [...counts.keys()].sort()) {
    const count = counts.get(name);
    if (count !== undefined) events[name] = count;
  }
  return { lines: tail.length, events, unparsed };
}

function eventName(line: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const event = record["event"];
  if (typeof event !== "string" || !EVENT_NAME.test(event)) return null;
  return event;
}

/** Keys and JSON types. User-chosen record keys become placeholders in the book. */
export function configShape(value: unknown, book: PlaceholderBook): Shape {
  return shapeOf(value, book, null);
}

function shapeOf(value: unknown, book: PlaceholderBook, parent: string | null): Shape {
  if (value === null) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (Array.isArray(value)) return value.map((item) => shapeOf(item, book, null));
  if (typeof value === "object") {
    const out: Record<string, Shape> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child === undefined) continue;
      out[keyOf(parent, key, book)] = shapeOf(child, book, key);
    }
    return out;
  }
  return "other";
}

function keyOf(parent: string | null, key: string, book: PlaceholderBook): string {
  if (parent !== null && RECORD_PARENTS.has(parent)) {
    const kind = USER_KIND[parent] ?? "id";
    return book.place(kind, key);
  }
  if (parent === "secrets" && key !== "providers") return book.place("secret", key);
  if (parent === "providers" && PROVIDER.has(key)) return key;
  const user = parent === null ? undefined : USER_KIND[parent];
  if (user !== undefined) return book.place(user, key);
  if (KEY_OK.test(key)) return key;
  return book.place("id", key);
}

function logOf(input: LogInput): LogReport {
  if (input.kind === "skipped") return "the configuration did not load, so the log was not read";
  if (input.kind === "none") return "no file log is configured";
  if (input.kind === "unread") return "the log file could not be read";
  return countEvents(input.text);
}

/** The document. The configuration is walked before the doctor's lines, so a name shared by both gets one placeholder. */
export function buildReport(input: {
  readonly version: string;
  readonly os: string;
  readonly arch: string;
  readonly node: string;
  readonly checks: readonly Check[];
  readonly config: unknown;
  readonly log: LogInput;
}): ReportDocument {
  const book = new PlaceholderBook();
  const shape = input.config === null ? null : configShape(input.config, book);
  return {
    hailReport: 1,
    version: reportVersion(input.version),
    platform: reportPlatform(input.os, input.arch, input.node),
    doctor: input.checks.map((check) => ({
      id: check.id,
      level: check.level,
      detail: check.detail,
      about: check.about.map((item) => book.place(item.kind, item.value)),
    })),
    log: logOf(input.log),
    configShape: shape ?? "the configuration did not load",
  };
}
