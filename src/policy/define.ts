import { isJobKind } from "../core/types.js";
import type { Readable, SnapshotField } from "../pipeline/types.js";
import { allPathsMatch, anyPathMatches, changedPaths, matchesAny } from "./paths.js";
import type { PolicyApi, PolicyDefinition } from "./types.js";

/** Every snapshot field a predicate may declare as an input. The `satisfies` clause keeps it in step with `PrSnapshot`. */
export const SNAPSHOT_FIELDS: readonly SnapshotField[] = Object.keys({
  pr: true,
  labels: true,
  consent: true,
  bodyTrust: true,
  approval: true,
  changeRequests: true,
  approverRoles: true,
  mergeability: true,
  checks: true,
  threads: true,
  activity: true,
  internalVerdict: true,
  externalVerdict: true,
  budgets: true,
} satisfies Record<SnapshotField, true>) as SnapshotField[];

/** Thrown for a definition that fails validation. Carries every problem, not only the first. */
export class PolicyDefinitionError extends Error {
  override readonly name = "PolicyDefinitionError";
  constructor(readonly problems: readonly string[]) {
    super(`invalid policy definition: ${problems.join("; ")}`);
  }
}

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_TEXT = 500;
const PARTS = [
  "name",
  "gatePredicates",
  "reviewRules",
  "riskyChangeRules",
  "skipRules",
  "noticeTemplates",
];
const STOPS = ["skip", "wait", "retry", "park", "refuse"];

type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_TEXT &&
    !/[\r\n]/.test(value)
  );
}

function validOnFail(value: unknown): boolean {
  if (typeof value === "string") return STOPS.includes(value);
  return isRecord(value) && typeof value["route"] === "string" && isJobKind(value["route"]);
}

/** Checks the fields every rule kind shares, then the kind's own, and reports duplicates. */
function checkRules(
  value: unknown,
  part: string,
  problems: string[],
  own: (rule: Fields, where: string) => void,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    problems.push(`${part} must be an array`);
    return;
  }
  const seen = new Set<string>();
  value.forEach((rule: unknown, index) => {
    const where = `${part}[${String(index)}]`;
    if (!isRecord(rule)) {
      problems.push(`${where} must be an object`);
      return;
    }
    const id = rule["id"];
    if (typeof id !== "string" || !NAME.test(id)) {
      problems.push(`${where}.id must be a lowercase name (letters, digits, hyphens)`);
    } else if (seen.has(id)) {
      problems.push(`${where}.id "${id}" is used twice in ${part}`);
    } else {
      seen.add(id);
    }
    if (!isText(rule["description"])) {
      problems.push(`${where}.description must be one line of text`);
    }
    own(rule, where);
  });
}

/**
 * Lists everything wrong with a plugin definition; an empty list means it is
 * valid. Plugins are plain JavaScript, so nothing about their shape is
 * trusted: a predicate that does not declare `onUnreadable`, an unknown key
 * or a duplicate id is rejected here, before any pull request is judged.
 */
export function validatePolicy(definition: unknown): string[] {
  if (!isRecord(definition)) return ["a policy definition must be an object"];
  const problems: string[] = [];
  const need = (ok: boolean, message: string): void => {
    if (!ok) problems.push(message);
  };
  for (const key of Object.keys(definition)) {
    need(PARTS.includes(key), `unknown key "${key}"`);
  }
  const name = definition["name"];
  need(
    typeof name === "string" && NAME.test(name),
    "name must be a lowercase name (letters, digits, hyphens; at most 40 characters)",
  );

  checkRules(definition["gatePredicates"], "gatePredicates", problems, (rule, where) => {
    const inputs = rule["inputs"];
    need(
      Array.isArray(inputs) &&
        inputs.every((input) => (SNAPSHOT_FIELDS as readonly unknown[]).includes(input)),
      `${where}.inputs must be an array of snapshot field names`,
    );
    need(
      ["refuse", "wait", "pass"].includes(rule["onUnreadable"] as string),
      `${where}.onUnreadable must be declared as "refuse", "wait" or "pass"`,
    );
    need(
      validOnFail(rule["onFail"]),
      `${where}.onFail must be a stop kind or { route: <job kind> }`,
    );
    need(
      rule["recheckAtMerge"] === undefined || typeof rule["recheckAtMerge"] === "boolean",
      `${where}.recheckAtMerge must be a boolean`,
    );
    need(
      rule["order"] === undefined || Number.isSafeInteger(rule["order"]),
      `${where}.order must be an integer`,
    );
    need(typeof rule["check"] === "function", `${where}.check must be a function`);
  });
  checkRules(definition["reviewRules"], "reviewRules", problems, (rule, where) => {
    need(typeof rule["apply"] === "function", `${where}.apply must be a function`);
  });
  checkRules(definition["riskyChangeRules"], "riskyChangeRules", problems, (rule, where) => {
    need(
      ["human-approval", "finding"].includes(rule["requires"] as string),
      `${where}.requires must be "human-approval" or "finding"`,
    );
    need(typeof rule["matches"] === "function", `${where}.matches must be a function`);
  });
  checkRules(definition["skipRules"], "skipRules", problems, (rule, where) => {
    need(
      ["internal-review", "external-review"].includes(rule["stage"] as string),
      `${where}.stage must be "internal-review" or "external-review"`,
    );
    need(typeof rule["skip"] === "function", `${where}.skip must be a function`);
  });

  const templates = definition["noticeTemplates"];
  if (templates !== undefined && !isRecord(templates)) {
    problems.push("noticeTemplates must be an object keyed by blocker reason");
  } else if (templates !== undefined) {
    for (const [reason, template] of Object.entries(templates)) {
      const where = `noticeTemplates["${reason}"]`;
      if (!isRecord(template)) {
        problems.push(`${where} must be an object`);
        continue;
      }
      need(
        Object.keys(template).every((key) => key === "why" || key === "actions"),
        `${where} may only have "why" and "actions"`,
      );
      need(
        template["why"] === undefined || isText(template["why"]),
        `${where}.why must be one line of text`,
      );
      const actions = template["actions"];
      need(
        actions === undefined || (Array.isArray(actions) && actions.every(isText)),
        `${where}.actions must be an array of one-line texts`,
      );
    }
  }
  return problems;
}

function freezeDeep(value: unknown): void {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeDeep(child);
}

/**
 * Validates a plugin definition and returns it deeply frozen, so a rule set
 * cannot change after it has been validated and listed. Throws
 * `PolicyDefinitionError` naming every problem.
 */
export function definePolicy(definition: PolicyDefinition): PolicyDefinition {
  const problems = validatePolicy(definition);
  if (problems.length > 0) throw new PolicyDefinitionError(problems);
  freezeDeep(definition);
  return definition;
}

/** The one `PolicyApi` instance handed to plugins. Frozen: a plugin cannot alter what another plugin sees. */
export const policyApi: PolicyApi = Object.freeze({
  version: 1,
  definePolicy,
  changedPaths,
  matchesAny,
  allPathsMatch,
  anyPathMatches,
  readValue<T>(field: Readable<T>): T | undefined {
    return field.ok ? field.value : undefined;
  },
});
