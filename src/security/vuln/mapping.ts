import { z } from "zod";

import type { Vulnerability, VulnSeverity } from "./types.js";

/**
 * Declarative description of an audit tool's JSON output.
 *
 * Paths are dot-separated keys. In `items`, `*` visits every element of an
 * array or every value of an object; each visited value that is an object is
 * one item. In a field path, a leading `^` steps from the item up to the
 * value visited by the previous `*` (and `^.^` one further), and a number
 * indexes an array. Each field lists alternatives; the first that yields a
 * string or number wins. Keys that themselves contain a dot are not supported.
 */
export interface OutputMapping {
  readonly items: string;
  readonly fields: {
    readonly id: readonly string[];
    readonly package: readonly string[];
    readonly severity: readonly string[];
    readonly version?: readonly string[] | undefined;
    readonly fixedIn?: readonly string[] | undefined;
    readonly url?: readonly string[] | undefined;
    readonly aliases?: readonly string[] | undefined;
  };
  /** Extra tool-specific severity words, lower-case, mapped to Hail's scale. */
  readonly severityMap?: Readonly<Record<string, VulnSeverity>> | undefined;
}

const severity = z.enum(["unknown", "low", "moderate", "high", "critical"]);
const paths = z.array(z.string().min(1)).min(1);

/** Schema of an {@link OutputMapping} in configuration. Unknown keys are rejected. */
export const outputMappingSchema = z
  .strictObject({
    items: z.string().min(1),
    fields: z.strictObject({
      id: paths,
      package: paths,
      severity: paths,
      version: paths.optional(),
      fixed_in: paths.optional(),
      url: paths.optional(),
      aliases: paths.optional(),
    }),
    severity_map: z.record(z.string(), severity).optional(),
  })
  .transform((raw): OutputMapping => {
    const { fixed_in: fixedIn, ...fields } = raw.fields;
    return { items: raw.items, fields: { ...fields, fixedIn }, severityMap: raw.severity_map };
  });

const SEVERITY_WORDS: Readonly<Record<string, VulnSeverity>> = {
  info: "low",
  low: "low",
  moderate: "moderate",
  medium: "moderate",
  high: "high",
  critical: "critical",
};

/**
 * Normalises a tool's severity. Words map by table; a number (or numeric
 * string) is read as a CVSS base score. Anything else is `unknown`, which the
 * policy can be told to block: an unrecognised severity is never read as low.
 */
export function normaliseSeverity(
  raw: unknown,
  extra: Readonly<Record<string, VulnSeverity>> = {},
): VulnSeverity {
  if (typeof raw === "string" && raw.trim() !== "") {
    const word = raw.trim().toLowerCase();
    const mapped = extra[word] ?? SEVERITY_WORDS[word];
    if (mapped !== undefined) return mapped;
  }
  const score =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(score) || score < 0 || score > 10) return "unknown";
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "moderate";
  return score > 0 ? "low" : "unknown";
}

type Json = unknown;
interface Visit {
  readonly value: Json;
  /** Values matched by `*` steps so far, nearest first. */
  readonly chain: readonly Json[];
}

function isObject(value: Json): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function step(value: Json, key: string): Json {
  if (Array.isArray(value)) return /^\d+$/u.test(key) ? (value as Json[])[Number(key)] : undefined;
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function children(value: Json): Json[] {
  if (Array.isArray(value)) return value as Json[];
  return isObject(value) ? Object.values(value) : [];
}

interface Item {
  readonly value: Json;
  /** Values matched by earlier `*` steps, nearest first; what `^` steps to. */
  readonly parents: readonly Json[];
}

function visitItems(root: Json, path: string): Item[] {
  let current: Visit[] = [{ value: root, chain: [] }];
  let seenWildcard = false;
  const segments = path.split(".");
  for (const segment of segments) {
    const next: Visit[] = [];
    for (const visit of current) {
      if (segment === "*") {
        for (const child of children(visit.value)) {
          next.push({ value: child, chain: [child, ...visit.chain] });
        }
      } else {
        const child = step(visit.value, segment);
        if (child === undefined && !seenWildcard) {
          throw new Error(`audit output has no "${segment}" where the mapping expects it`);
        }
        if (child !== undefined) next.push({ value: child, chain: visit.chain });
      }
    }
    if (segment === "*") seenWildcard = true;
    current = next;
  }
  const endsWithWildcard = segments.at(-1) === "*";
  return current.map((visit) => ({
    value: visit.value,
    parents: endsWithWildcard ? visit.chain.slice(1) : visit.chain,
  }));
}

function resolve(item: Item, path: string): Json {
  let value: Json = item.value;
  let up = 0;
  for (const segment of path.split(".")) {
    if (segment === "^") {
      value = item.parents[up];
      up += 1;
    } else {
      value = step(value, segment);
    }
  }
  return value;
}

/** First alternative that yields a non-empty string or a number, as a string. */
function pickText(item: Item, alternatives: readonly string[] | undefined): string | undefined {
  for (const path of alternatives ?? []) {
    const value = resolve(item, path);
    if (typeof value === "string" && value !== "") return value;
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

/** First alternative that yields an array; its string elements. */
function pickList(item: Item, alternatives: readonly string[] | undefined): string[] {
  for (const path of alternatives ?? []) {
    const value = resolve(item, path);
    if (Array.isArray(value)) {
      return (value as Json[]).filter((entry): entry is string => typeof entry === "string");
    }
  }
  return [];
}

/**
 * Maps an audit tool's JSON output to vulnerabilities.
 *
 * Fails closed: output that is not JSON, that lacks the structure the mapping
 * names, or that has an item without an id or a package throws, so a changed
 * or broken output shape is never read as "no vulnerabilities". Error
 * messages name mapping fields only and never quote the output.
 *
 * @throws {Error} when the output does not fit the mapping.
 */
export function mapAuditOutput(
  stdout: string,
  mapping: OutputMapping,
  source: string,
): Vulnerability[] {
  let root: Json;
  try {
    root = JSON.parse(stdout);
  } catch {
    throw new Error("audit output is not valid JSON");
  }
  const seen = new Set<string>();
  const out: Vulnerability[] = [];
  for (const item of visitItems(root, mapping.items)) {
    if (!isObject(item.value)) continue;
    const id = pickText(item, mapping.fields.id);
    const pkg = pickText(item, mapping.fields.package);
    if (id === undefined || pkg === undefined) {
      throw new Error("an audit item has no id or no package under the mapped fields");
    }
    const version = pickText(item, mapping.fields.version);
    const key = JSON.stringify([id, pkg, version ?? ""]);
    if (seen.has(key)) continue;
    seen.add(key);
    const fixedIn = pickText(item, mapping.fields.fixedIn);
    const url = pickText(item, mapping.fields.url);
    out.push({
      id,
      package: pkg,
      severity: normaliseSeverity(pickText(item, mapping.fields.severity), mapping.severityMap),
      aliases: pickList(item, mapping.fields.aliases),
      source,
      ...(version === undefined ? {} : { version }),
      ...(fixedIn === undefined ? {} : { fixedIn }),
      ...(url === undefined ? {} : { url }),
    });
  }
  return out;
}
