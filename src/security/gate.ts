import { redact } from "../util/redact.js";
import type { RiskyChange } from "./riskyChanges.js";
import type { SecretFinding, SecretScanResult } from "./scan.js";
import { describeFinding } from "./scan.js";
import type { VulnEvaluation } from "./vuln/policy.js";

/**
 * A value read at the point of use, or the fact that it could not be read.
 * Structurally the same as the pipeline's `Readable`, declared here because
 * this module sits below the pipeline.
 */
export type SecurityReadable<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly why: "unreadable" | "rate-limited" };

/** Why a security predicate did not pass. Shaped like the pipeline's `Blocker`. */
export interface SecurityBlocker {
  readonly predicate: string;
  /** Stable lowercase code; notices are once per (reason, head). */
  readonly reason: string;
  /** One plain sentence. Built from counts and rule ids only: no paths, no values, no tool output. */
  readonly message: string;
  /** `wait`: the result is for another head and a fresh one is coming. `refuse`: a human must act. */
  readonly stop: "refuse" | "wait";
}

/** Everything the security predicates read. Each result names the commit it was computed for. */
export interface SecurityGateInput {
  /** The pull request's current head. */
  readonly head: string;
  readonly secretScan: SecurityReadable<{
    readonly head: string;
    readonly result: SecretScanResult;
  }>;
  readonly vulnerabilities: SecurityReadable<{
    readonly head: string;
    readonly evaluation: VulnEvaluation;
  }>;
  readonly riskyChanges: SecurityReadable<{
    readonly head: string;
    readonly changes: readonly RiskyChange[];
    /**
     * A person who may approve a merge approved exactly this head. The host takes it from the
     * policy module's `humanApprovalsAtHead`: anybody else's approval counts for nothing.
     */
    readonly humanApprovedHead: boolean;
  }>;
}

/**
 * One security condition of the merge gate. Pure. Every security predicate
 * fails closed on an unreadable input and is evaluated again, on fresh
 * inputs, immediately before the merge is written.
 */
export interface SecurityPredicate {
  readonly id: string;
  readonly input: keyof Omit<SecurityGateInput, "head">;
  readonly onUnreadable: "refuse";
  readonly recheckAtMerge: true;
  check(input: SecurityGateInput): "pass" | SecurityBlocker;
}

function guard<T extends { readonly head: string }>(
  predicate: string,
  head: string,
  input: SecurityReadable<T>,
  check: (value: T) => "pass" | Omit<SecurityBlocker, "predicate">,
): "pass" | SecurityBlocker {
  if (!input.ok) {
    return {
      predicate,
      reason: "unreadable",
      message: "The security check result could not be read, so it is treated as failing.",
      stop: "refuse",
    };
  }
  // A result binds to the commit it was computed for, like a review does.
  if (input.value.head !== head) {
    return {
      predicate,
      reason: "stale",
      message: "The security check result is for an earlier commit; a new one is needed.",
      stop: "wait",
    };
  }
  const outcome = check(input.value);
  return outcome === "pass" ? "pass" : { predicate, ...outcome };
}

const plural = (count: number, noun: string): string =>
  `${String(count)} ${noun}${count === 1 ? "" : "s"}`;

/** Passes only when a secret scan of exactly this head found nothing that is not allow-listed. */
export const secretsClean: SecurityPredicate = {
  id: "secrets-clean",
  input: "secretScan",
  onUnreadable: "refuse",
  recheckAtMerge: true,
  check: (input) =>
    guard("secrets-clean", input.head, input.secretScan, ({ result }) => {
      if (result.findings.length === 0 && result.incomplete === true) {
        return {
          reason: "secret-scan-incomplete",
          message: "The secret scan could not read all of the change.",
          stop: "refuse",
        };
      }
      if (result.findings.length === 0) return "pass";
      const rules = [...new Set(result.findings.map((finding) => finding.ruleId))].sort();
      return {
        reason: "secrets-found",
        message: `The secret scan found ${plural(result.findings.length, "possible secret")} (${rules.join(", ")}).`,
        stop: "refuse",
      };
    }),
};

/** Passes only when the vulnerability policy passed for exactly this head. `unavailable` blocks: fail closed. */
export const vulnsWithinPolicy: SecurityPredicate = {
  id: "vulns-within-policy",
  input: "vulnerabilities",
  onUnreadable: "refuse",
  recheckAtMerge: true,
  check: (input) =>
    guard("vulns-within-policy", input.head, input.vulnerabilities, ({ evaluation }) => {
      if (evaluation.status === "pass") return "pass";
      if (evaluation.status === "unavailable") {
        return {
          reason: "vuln-check-unavailable",
          message: `A required vulnerability check did not complete (${plural(evaluation.failures.length, "failed scan")}).`,
          stop: "refuse",
        };
      }
      return {
        reason: "vulns-over-policy",
        message: `${String(evaluation.blocking.length)} known ${evaluation.blocking.length === 1 ? "vulnerability" : "vulnerabilities"} at or above the configured severity would be merged.`,
        stop: "refuse",
      };
    }),
};

/** Passes unless a risky-change rule demands a human approval that this head does not have. */
export const riskyChangesApproved: SecurityPredicate = {
  id: "risky-changes-approved",
  input: "riskyChanges",
  onUnreadable: "refuse",
  recheckAtMerge: true,
  check: (input) =>
    guard("risky-changes-approved", input.head, input.riskyChanges, (value) => {
      const needing = value.changes.filter((change) => change.action === "require-human-approval");
      if (needing.length === 0 || value.humanApprovedHead) return "pass";
      const rules = needing.map((change) => change.ruleId).sort();
      return {
        reason: "risky-change-unapproved",
        message: `This change needs a human approval at the current commit (${rules.join(", ")}).`,
        stop: "refuse",
      };
    }),
};

/** The security predicates in evaluation order. */
export const SECURITY_PREDICATES: readonly SecurityPredicate[] = [
  secretsClean,
  vulnsWithinPolicy,
  riskyChangesApproved,
];

/** Every blocker the security predicates raise for this input; empty means the security gate passes. */
export function evaluateSecurityGate(
  input: SecurityGateInput,
  predicates: readonly SecurityPredicate[] = SECURITY_PREDICATES,
): SecurityBlocker[] {
  return predicates
    .map((predicate) => predicate.check(input))
    .filter((outcome): outcome is SecurityBlocker => outcome !== "pass");
}

/**
 * Makes a file path safe to post: characters outside a conservative set
 * become `?` and the length is capped, so a hostile file name can carry no
 * markup, mention, marker or instruction into a notice.
 */
export function safePath(path: string): string {
  const cleaned = path.replace(/[^A-Za-z0-9._/+-]/gu, "?");
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

function safeLine(finding: Omit<SecretFinding, "origin">): string {
  // A name is text from the change, and could itself be shaped like a secret.
  return describeFinding({ ...finding, path: safePath(redact(finding.path)) });
}

const MAX_LISTED = 20;

/** The findings as lines for a notice: file, line and rule, never a value. At most 20, then how many more. */
export function listFindings(findings: readonly Omit<SecretFinding, "origin">[]): string[] {
  const listed = findings.slice(0, MAX_LISTED).map((finding) => `- ${safeLine(finding)}`);
  const more = findings.length - listed.length;
  return more > 0 ? [...listed, `- and ${String(more)} more`] : listed;
}

/** The decision on pushing an agent's commits. */
export type PushDecision =
  | { readonly push: true }
  | {
      readonly push: false;
      /** Stable code for the single notice. */
      readonly reason: "secrets-in-commit" | "scan-incomplete";
      readonly what: string;
      readonly why: string;
      readonly actions: readonly string[];
    };

/**
 * Decides whether commits an agent made may be pushed, from a scan of the
 * commits that would be pushed. Any finding refuses the push, and so does a
 * scan that did not see all of the change: nothing leaves the host. The refusal carries the text of ONE notice that lists file, line
 * and rule id for each finding and never a value.
 */
export function decidePush(scan: SecretScanResult): PushDecision {
  if (scan.findings.length === 0 && scan.incomplete === true) {
    return {
      push: false,
      reason: "scan-incomplete",
      what: "The fix was not pushed.",
      why: "The secret scan could not read all of the change, so nothing shows that it holds no secret.",
      actions: [
        "Nothing was pushed.",
        "Look for a very large or binary file or a commit message of more than 64 KB in the change, and make the fix by hand if it is needed.",
      ],
    };
  }
  if (scan.findings.length === 0) return { push: true };
  return {
    push: false,
    reason: "secrets-in-commit",
    what: "The fix was not pushed.",
    why: [
      `The secret scan has ${plural(scan.findings.length, "finding")} in the commits an agent produced:`,
      ...listFindings(scan.findings),
    ].join("\n"),
    actions: [
      "Nothing was pushed and the commits were discarded on the host.",
      "If a finding is a false positive, allow-list it on the base branch with a reason, then ask for the fix again.",
    ],
  };
}

/** A review finding raised by the host, shaped like the pipeline's `Finding` without its id. */
export interface HostFinding {
  readonly severity: "BLOCKER" | "MAJOR" | "MINOR";
  readonly category: "security";
  readonly title: string;
  readonly body: string;
  readonly file?: string;
  readonly line?: number;
}

/** Secrets already in a pull request become BLOCKER findings: rule id, file and line, never the value. */
export function secretReviewFindings(scan: SecretScanResult): HostFinding[] {
  return scan.findings.map((finding) => ({
    severity: "BLOCKER",
    category: "security",
    title: `Possible secret (${finding.ruleId})`,
    body: `${safeLine(finding)}. Remove the value from the branch and rotate the credential; if it is a false positive, allow-list it on the base branch.`,
    file: safePath(finding.path),
    line: finding.line,
  }));
}

/** Risky changes whose action is `finding` become review findings with the rule's severity. */
export function riskyChangeFindings(changes: readonly RiskyChange[]): HostFinding[] {
  return changes
    .filter((change) => change.action === "finding")
    .map((change) => ({
      severity: change.severity,
      category: "security",
      title: `Risky change (${change.ruleId})`,
      body: `${plural(change.paths.length, "changed file")} matched the rule \`${change.ruleId}\`; check that the change is intended.`,
      ...(change.paths[0] === undefined ? {} : { file: safePath(change.paths[0]) }),
    }));
}
