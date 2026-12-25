/**
 * Hail's own statuses on a pull request's head commit (`hail/review`,
 * `hail/gate`), so branch protection can require Hail and people can see the
 * state at a glance. These builders only produce the payload; the host posts
 * it where the forge allows.
 */

/** The state vocabulary shared by commit statuses on every supported forge. */
export type OwnStatusState = "pending" | "success" | "failure" | "error";

/** One status to publish on a commit. Contains no untrusted text. */
export interface OwnStatus {
  /** The status name, such as `hail/review`. */
  readonly context: string;
  /** The commit it is published on. */
  readonly sha: string;
  readonly state: OwnStatusState;
  /** Short plain text, at most {@link MAX_STATUS_DESCRIPTION} characters. */
  readonly description: string;
  readonly targetUrl?: string;
}

/** Longest description published; the shortest limit among the supported forges. */
export const MAX_STATUS_DESCRIPTION = 140;

/** Options shared by the status builders. */
export interface OwnStatusOptions {
  /** The context prefix. Default `hail`. */
  readonly prefix?: string;
  /** A link to more detail. Must be an `https:` URL, otherwise it is dropped. */
  readonly targetUrl?: string;
}

const CODE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const PREFIX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u;

/** A reason code as given, or `unspecified` when it is not a plain lowercase code. */
function safeCode(code: string): string {
  return CODE.test(code) ? code : "unspecified";
}

function clip(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= MAX_STATUS_DESCRIPTION) return text;
  return `${chars.slice(0, MAX_STATUS_DESCRIPTION - 3).join("")}...`;
}

function count(n: number): number {
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function build(
  name: string,
  sha: string,
  state: OwnStatusState,
  description: string,
  options: OwnStatusOptions,
): OwnStatus {
  const prefix =
    options.prefix !== undefined && PREFIX.test(options.prefix) ? options.prefix : "hail";
  const url = options.targetUrl;
  return {
    context: `${prefix}/${name}`,
    sha,
    state,
    description: clip(description),
    ...(url !== undefined && /^https:\/\/[^\s]+$/u.test(url) ? { targetUrl: url } : {}),
  };
}

/** Where the internal review of a head stands. */
export type ReviewStatusInput =
  | { readonly phase: "queued" | "running" }
  | { readonly phase: "pass" }
  | { readonly phase: "changes"; readonly blockers: number; readonly majors: number }
  | { readonly phase: "unparseable" }
  /** A rule decided no review was needed; `rule` is the stable code that decided. */
  | { readonly phase: "skipped"; readonly rule: string };

/**
 * The `hail/review` status for a head.
 *
 * Invariants: `success` only for a recorded pass (or a rule-decided skip) at
 * this head; a review with no usable result is `error`, never success; the
 * description is built from fixed words, counts and validated codes only.
 */
export function reviewStatus(
  sha: string,
  input: ReviewStatusInput,
  options: OwnStatusOptions = {},
): OwnStatus {
  switch (input.phase) {
    case "queued":
      return build("review", sha, "pending", "Review queued", options);
    case "running":
      return build("review", sha, "pending", "Review in progress", options);
    case "pass":
      return build("review", sha, "success", "Review passed for this commit", options);
    case "changes":
      return build(
        "review",
        sha,
        "failure",
        `Changes requested: ${String(count(input.blockers))} blocker(s), ${String(count(input.majors))} major`,
        options,
      );
    case "unparseable":
      return build("review", sha, "error", "The review produced no usable result", options);
    case "skipped":
      return build("review", sha, "success", `No review needed (${safeCode(input.rule)})`, options);
  }
}

/** Where the merge gate stands for a head. `reasons` are stable blocker codes. */
export type GateStatusInput =
  | { readonly outcome: "pass" }
  | { readonly outcome: "merged" }
  | { readonly outcome: "waiting"; readonly reasons: readonly string[] }
  | { readonly outcome: "blocked"; readonly reasons: readonly string[] }
  | { readonly outcome: "error" };

function reasonList(reasons: readonly string[]): string {
  const codes = [...new Set(reasons.map(safeCode))];
  return codes.length === 0 ? "unspecified" : codes.join(", ");
}

/**
 * The `hail/gate` status for a head.
 *
 * Invariants: `success` only when the gate passed (or the merge happened) for
 * this head; a gate that could not be evaluated is `error`; reason codes that
 * are not plain lowercase codes are replaced, so no untrusted text is
 * published.
 */
export function gateStatus(
  sha: string,
  input: GateStatusInput,
  options: OwnStatusOptions = {},
): OwnStatus {
  switch (input.outcome) {
    case "pass":
      return build("gate", sha, "success", "All merge conditions hold for this commit", options);
    case "merged":
      return build("gate", sha, "success", "Merged", options);
    case "waiting":
      return build("gate", sha, "pending", `Waiting: ${reasonList(input.reasons)}`, options);
    case "blocked":
      return build("gate", sha, "failure", `Blocked: ${reasonList(input.reasons)}`, options);
    case "error":
      return build("gate", sha, "error", "The merge conditions could not be evaluated", options);
  }
}
