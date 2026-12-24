/** Severity of a known vulnerability, lowest to highest. `unknown` means the source did not say. */
export type VulnSeverity = "unknown" | "low" | "moderate" | "high" | "critical";

/** Severities in ascending order; `unknown` sorts below `low`. */
export const SEVERITY_ORDER: readonly VulnSeverity[] = [
  "unknown",
  "low",
  "moderate",
  "high",
  "critical",
];

/** One known vulnerability in one package, as reported by a source. */
export interface Vulnerability {
  /** The advisory identifier the source uses (an advisory id or its URL). */
  readonly id: string;
  /** Other identifiers for the same advisory. */
  readonly aliases: readonly string[];
  readonly package: string;
  readonly severity: VulnSeverity;
  /** The affected version found, when the source reports it. */
  readonly version?: string;
  /** The version or range that fixes it, when the source reports it. */
  readonly fixedIn?: string;
  readonly url?: string;
  /** Id of the {@link VulnSource} that reported it. */
  readonly source: string;
}

/**
 * The result of one scan. A failed scan is a value, not an exception, and is
 * never read as "no vulnerabilities": the policy decides what a failure means.
 */
export type VulnScanOutcome =
  | { readonly ok: true; readonly vulnerabilities: readonly Vulnerability[] }
  | {
      readonly ok: false;
      readonly reason: "error" | "timeout" | "unparseable";
      /** Short host-written explanation. Never tool output, which is untrusted. */
      readonly detail: string;
    };

/** What a source is asked to scan: one checked-out tree. */
export interface VulnScanTarget {
  /** Absolute path of the checkout. */
  readonly workspaceDir: string;
  /** The commit that is checked out there. */
  readonly commit: string;
}

/**
 * A pluggable source of vulnerability data: an audit command run on the host,
 * a forge's own alerts, or a forge's dependency review.
 *
 * - `inventory`: reports everything vulnerable in the scanned tree. The host
 *   scans base and head and the policy works out what the change introduced.
 * - `introduced`: already reports only what the change introduces (for
 *   example a dependency review); there is no base scan.
 */
export interface VulnSource {
  readonly id: string;
  readonly reports: "inventory" | "introduced";
  /** Must not throw for an expected failure; returns `ok: false` instead. */
  scan(target: VulnScanTarget): Promise<VulnScanOutcome>;
}
