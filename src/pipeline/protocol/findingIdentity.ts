import { createHash } from "node:crypto";

import { normaliseFindingTitle } from "../types.js";
import type { Finding, FindingFingerprint, FindingSource } from "../types.js";

function normalisePath(path: string | undefined): string | null {
  const clean = (path ?? "").replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
  return clean === "" ? null : clean;
}

/**
 * Computes the contract's {@link FindingFingerprint} for a finding. The host
 * calls this; a fingerprint a model supplied is never used.
 *
 * Invariant: there is one fingerprint type and one comparison, the
 * contract's `sameFinding`. This function only fills the type in: the source
 * as given, the path with `/` separators, the reported line, and a hash of
 * the contract's `normaliseFindingTitle`. Because the source is part of the
 * fingerprint, an internal and an external finding never match.
 */
export function fingerprintFinding(
  finding: Pick<Finding, "title" | "file" | "line">,
  source: FindingSource,
): FindingFingerprint {
  return {
    source,
    path: normalisePath(finding.file),
    line: finding.line ?? null,
    titleHash: createHash("sha256")
      .update(normaliseFindingTitle(finding.title), "utf8")
      .digest("hex")
      .slice(0, 16),
  };
}
