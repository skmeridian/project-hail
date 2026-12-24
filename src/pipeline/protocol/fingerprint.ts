import { createHash } from "node:crypto";

import type { Finding } from "../types.js";

/** Who raised a finding: `internal` for the internal reviewer, otherwise an external reviewer id. */
export type FindingSource = string;

/** A finding together with its source and fingerprint. */
export interface FingerprintedFinding {
  readonly source: FindingSource;
  /** `fp1:<16 hex>`; see {@link fingerprintFinding}. */
  readonly fingerprint: string;
  readonly line?: number;
}

/** Default distance in lines within which two findings on one file count as the same place. */
export const DEFAULT_LINE_WINDOW = 10;

/** Folds a title so that wording noise (case, punctuation, spacing, width forms) does not change it. */
function normaliseTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalisePath(path: string | undefined): string {
  return (path ?? "").replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
}

/**
 * A stable fingerprint of what a finding is about: its source, its file and
 * its normalised title. The line is deliberately left out, because code moves
 * between rounds; {@link sameFinding} compares lines within a window instead.
 *
 * Invariant: the source is part of the fingerprint, so a finding from the
 * internal reviewer and one from an external reviewer never share a
 * fingerprint, however alike their text. Each reviewer's findings are
 * answered to that reviewer.
 */
export function fingerprintFinding(
  finding: Pick<Finding, "title" | "file">,
  source: FindingSource,
): string {
  const material = JSON.stringify([
    source,
    normalisePath(finding.file),
    normaliseTitle(finding.title),
  ]);
  return `fp1:${createHash("sha256").update(material, "utf8").digest("hex").slice(0, 16)}`;
}

/** Attaches source and fingerprint to a finding. */
export function fingerprinted(
  finding: Pick<Finding, "title" | "file" | "line">,
  source: FindingSource,
): FingerprintedFinding {
  return {
    source,
    fingerprint: fingerprintFinding(finding, source),
    ...(finding.line === undefined ? {} : { line: finding.line }),
  };
}

/**
 * True when two findings are the same finding seen again: same source, same
 * fingerprint, and lines within `lineWindow` of each other when both carry a
 * line. Used to recognise a finding that keeps coming back across rounds.
 *
 * Invariant: findings from different sources are never the same finding.
 */
export function sameFinding(
  a: FingerprintedFinding,
  b: FingerprintedFinding,
  lineWindow: number = DEFAULT_LINE_WINDOW,
): boolean {
  if (a.source !== b.source || a.fingerprint !== b.fingerprint) return false;
  if (a.line === undefined || b.line === undefined) return true;
  return Math.abs(a.line - b.line) <= lineWindow;
}
