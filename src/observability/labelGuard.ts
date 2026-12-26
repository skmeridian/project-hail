import type { LabelValues, MetricDefinition, RejectionReason } from "./types.js";

/** The value that replaces a refused label value and names the overflow series. */
export const OTHER_LABEL_VALUE = "other";

/** Longest label value accepted. Real categories are short; free text is not a category. */
export const MAX_LABEL_VALUE_LENGTH = 64;

const DIGITS_ONLY = /^[0-9]+$/u;
const HEX_RUN = /^[0-9a-f]{7,64}$/iu;
const UNSAFE_CHARS = /[\s#]/u;

/**
 * True when a label value is a category rather than an identifier.
 *
 * Refused shapes are the ones that make series counts grow without bound:
 * numbers (pull request and job ids), hexadecimal runs (commits), anything
 * with `#` (thread keys) or whitespace (free text), and long strings. The
 * empty string is accepted and means "not applicable".
 */
export function isBoundedLabelValue(value: string): boolean {
  if (value.length > MAX_LABEL_VALUE_LENGTH) return false;
  if (UNSAFE_CHARS.test(value)) return false;
  if (DIGITS_ONLY.test(value)) return false;
  if (HEX_RUN.test(value) && /[0-9]/u.test(value)) return false;
  return true;
}

/** The result of checking a sample's labels against its definition. */
export interface GuardedLabels {
  /** One value per declared label, in declaration order. */
  readonly values: readonly string[];
  /** One entry per problem found; empty when the labels were clean. */
  readonly rejections: readonly RejectionReason[];
}

/**
 * Fits a sample's labels to its definition: undeclared labels are removed,
 * missing ones become the empty string, and a value that looks like an
 * identifier is replaced by {@link OTHER_LABEL_VALUE}. The sample itself is
 * kept, so totals stay right even when a label was wrong.
 */
export function guardLabels(definition: MetricDefinition, labels: LabelValues): GuardedLabels {
  const rejections: RejectionReason[] = [];
  for (const key of Object.keys(labels)) {
    if (!definition.labels.includes(key)) rejections.push("unknown-label");
  }
  const values = definition.labels.map((key) => {
    const value = labels[key] ?? "";
    if (isBoundedLabelValue(value)) return value;
    rejections.push("label-value");
    return OTHER_LABEL_VALUE;
  });
  return { values, rejections };
}

/** Rebuilds a label object from ordered values. */
export function labelsOf(definition: MetricDefinition, values: readonly string[]): LabelValues {
  const out: Record<string, string> = {};
  definition.labels.forEach((key, index) => {
    out[key] = values[index] ?? "";
  });
  return out;
}

const NAME = /^hail_[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;
const LABEL = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;
const FORBIDDEN_LABELS: readonly string[] = [
  "le",
  "quantile",
  "pr",
  "number",
  "sha",
  "head",
  "commit",
  "thread",
  "thread_key",
  "job_id",
  "run_id",
  "delivery_id",
  "user",
  "author",
  "branch",
  "title",
  "login",
  "email",
  "repo",
  "repository",
  "path",
  "url",
  "message",
];

/**
 * Checks a set of definitions and returns every problem found (empty when
 * valid). It refuses, at start-up rather than at scrape time, names outside
 * the `hail_*` scheme, duplicate names, counters without `_total`, labels that
 * would carry an identifier, and histograms without strictly increasing buckets.
 */
export function validateDefinitions(definitions: readonly MetricDefinition[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const def of definitions) {
    const at = `metric ${def.name}`;
    if (!NAME.test(def.name)) problems.push(`${at}: name must match hail_<lowercase_words>`);
    if (seen.has(def.name)) problems.push(`${at}: declared twice`);
    seen.add(def.name);
    if (def.type === "counter" && !def.name.endsWith("_total")) {
      problems.push(`${at}: a counter name must end in _total`);
    }
    if (def.type !== "counter" && def.name.endsWith("_total")) {
      problems.push(`${at}: only a counter name may end in _total`);
    }
    if (def.type === "histogram" && /_(?:bucket|sum|count)$/u.test(def.name)) {
      problems.push(`${at}: a histogram name must not end in _bucket, _sum or _count`);
    }
    if (def.help.trim() === "") problems.push(`${at}: help text is required`);
    if (new Set(def.labels).size !== def.labels.length) problems.push(`${at}: duplicate label`);
    for (const label of def.labels) {
      if (!LABEL.test(label)) problems.push(`${at}: label ${label} must be lowercase words`);
      if (FORBIDDEN_LABELS.includes(label)) {
        problems.push(`${at}: label ${label} would carry an identifier or is reserved`);
      }
    }
    const buckets = def.buckets;
    if (def.type === "histogram") {
      if (buckets === undefined || buckets.length === 0) {
        problems.push(`${at}: a histogram needs buckets`);
      } else if (
        buckets.some(
          (bound, i) => !Number.isFinite(bound) || bound <= (buckets[i - 1] ?? -Infinity),
        )
      ) {
        problems.push(`${at}: buckets must be finite and strictly increasing`);
      }
    } else if (buckets !== undefined) {
      problems.push(`${at}: only a histogram may declare buckets`);
    }
  }
  return problems;
}
