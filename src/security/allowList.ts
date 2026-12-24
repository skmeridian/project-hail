import { z } from "zod";

import { matchesPath } from "./pathMatch.js";
import { SECRET_RULE_IDS } from "./rules.js";

/**
 * One allow-list entry. It names a path pattern, a rule id, or both; with
 * both, only that rule is allowed in those files. Every entry carries a
 * reason so an exception is never anonymous.
 */
export interface AllowEntry {
  readonly path?: string;
  readonly rule?: string;
  readonly reason: string;
}

/**
 * The secret-scan allow-list. It is always loaded from the BASE branch (or
 * from the installation's own configuration), never from the change under
 * scan: a pull request cannot allow-list itself.
 */
export interface AllowList {
  readonly allow: readonly AllowEntry[];
  /**
   * Whether the inline pragma is honoured. Even when true it only applies to
   * lines that already exist on the base; a pragma on an added line is ignored.
   */
  readonly inlinePragma: boolean;
  /** The pragma word; `hail:allow-secret` when absent. */
  readonly pragmaTag?: string;
}

/** The allow-list that allows nothing. Used when the base branch has none. */
export const EMPTY_ALLOW_LIST: AllowList = { allow: [], inlinePragma: false };

const entrySchema = z
  .strictObject({
    path: z.string().min(1).optional(),
    rule: z.enum(SECRET_RULE_IDS).optional(),
    reason: z.string().min(1),
  })
  .refine((entry) => entry.path !== undefined || entry.rule !== undefined, {
    message: "an allow entry needs a path, a rule, or both",
  });

const allowListSchema = z.strictObject({
  allow: z.array(entrySchema).default([]),
  inline_pragma: z.boolean().default(false),
});

/**
 * Validates an allow-list read from configuration. Unknown keys and unknown
 * rule ids are errors, not warnings: a mistyped exception must not silently
 * change what is scanned.
 *
 * @throws {Error} with a message that names the invalid field, never its surroundings.
 */
export function parseAllowList(input: unknown): AllowList {
  const parsed = allowListSchema.safeParse(input);
  if (!parsed.success) {
    const where = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`invalid secret-scan allow-list: ${where}`);
  }
  const allow = parsed.data.allow.map((entry): AllowEntry => ({
    reason: entry.reason,
    ...(entry.path === undefined ? {} : { path: entry.path }),
    ...(entry.rule === undefined ? {} : { rule: entry.rule }),
  }));
  return { allow, inlinePragma: parsed.data.inline_pragma };
}

/** True when an entry of the allow-list covers this rule in this file. */
export function isAllowed(list: AllowList, ruleId: string, path: string): boolean {
  return list.allow.some(
    (entry) =>
      (entry.rule === undefined || entry.rule === ruleId) &&
      (entry.path === undefined || matchesPath(entry.path, path)),
  );
}

/** The default inline pragma word. */
export const DEFAULT_PRAGMA_TAG = "hail:allow-secret";

/**
 * Rule ids named by an inline pragma on this line, such as
 * `hail:allow-secret connection-string`. The pragma must name at least one
 * rule; a bare pragma allows nothing.
 */
export function pragmaRules(line: string, tag: string = DEFAULT_PRAGMA_TAG): readonly string[] {
  const at = line.indexOf(tag);
  if (at === -1) return [];
  const names = /^((?:[ \t]+[a-z][a-z0-9-]*)+)/u.exec(line.slice(at + tag.length))?.[1];
  if (names === undefined) return [];
  return names.trim().split(/[ \t]+/u);
}
