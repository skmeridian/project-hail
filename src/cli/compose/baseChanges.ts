import { createHash } from "node:crypto";

import { z } from "zod";

import { MAX_FINDINGS, MAX_TEXT } from "../../core/scanResultsPg.js";
import type { StoredFinding } from "../../core/scanResultsPg.js";
import type { CodeHost, PullRequest } from "../../forge/types.js";
import type { BaseChange } from "../../pipeline/gate/index.js";
import type { JudgedScan } from "../../security/outcome.js";
import type { BaseMerges, JudgedMerge, UnjudgedCause } from "../../workspace/baseMerges.js";
import type { MissingFile } from "../../workspace/stillMissing.js";
import { MISSING_SHOWN } from "../../workspace/plainlyGone.js";

/**
 * Raise it when a stored result would no longer mean what this code reads.
 * Older results then no longer count.
 *
 * 2: a plain loss is kept by path, and what cannot be named is counted on that
 * merge. Version 1 could hide those losses in one `not-judged` row.
 */
const COMPARISON_VERSION = 2;

/** Lost findings that keep the text of the lines. The rest keep the counts only, so the row stays small. */
const LOST_LINES_KEPT = 3;

/**
 * NUL, or a surrogate that is not one half of a pair. Postgres jsonb refuses
 * both. A pair is one character and stores.
 */
const NOT_IN_JSONB = /[\0\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/** Identifies how the merges of the base are compared, and the files that are left out. */
export function baseChangesDigest(lockfiles: readonly string[]): string {
  const value = JSON.stringify([COMPARISON_VERSION, "base-changes", lockfiles]);
  return createHash("sha256").update(value).digest("hex");
}

/** Whether a stored finding says exactly this path. Git's output that is no UTF-8 has lost its bytes. */
const canBeNamed = (path: string): boolean =>
  path.length <= MAX_TEXT && !/[\0\uFFFD]|\p{Surrogate}/u.test(path);

/** A missing line jsonb can hold, cut to the bound. One it cannot is nothing, and the finding stays. */
const jsonbLine = (line: string): string =>
  NOT_IN_JSONB.test(line) ? "" : line.slice(0, MISSING_SHOWN.chars);

const countsOf = (
  file: MissingFile,
  lines: boolean,
): {
  readonly found: number;
  readonly distinctive: number;
  readonly missing: readonly string[];
  readonly compared?: number;
  readonly lines?: number;
} => {
  const counted = {
    found: file.found,
    distinctive: file.distinctive,
    missing: lines ? file.missing.slice(0, MISSING_SHOWN.lines).map(jsonbLine) : [],
  };
  if (file.compared !== undefined && file.lines !== undefined && file.compared < file.lines) {
    return { ...counted, compared: file.compared, lines: file.lines };
  }
  return counted;
};

/** Only the first lost findings of the list that is stored keep their lines. */
const limitLines = (findings: readonly StoredFinding[]): StoredFinding[] => {
  let left = LOST_LINES_KEPT;
  return findings.map((finding) => {
    if (finding["what"] !== "lost") return finding;
    if (left > 0) {
      left -= 1;
      return finding;
    }
    return { ...finding, missing: [] };
  });
};

/** What {@link judgeBaseMerges} decides, and whether it is the answer to store for the head. */
export interface JudgedBaseMerges extends JudgedScan {
  /**
   * False when the run ran out of time. The answer is not stored: another run
   * can finish, so this one must not block for good.
   */
  readonly remember: boolean;
}

/**
 * What the comparison of the merges comes to.
 *
 * `blocked`: a change of the base is plainly gone, or a merge could not be
 * judged and never will be. A run that ran out of time is not stored. With a
 * lost change it is `blocked`; without one it is `unreadable`, and it is
 * asked again.
 *
 * Invariant: what is stored is complete or says that it is not. Every plain
 * loss whose path can be stored is a `lost` row, as many as fit. What cannot
 * be named is one `unnamed` row for that merge, with how many. When even
 * those rows do not fit, the last entry is `more`.
 */
export function judgeBaseMerges({ found, unjudged }: BaseMerges): JudgedBaseMerges {
  const whole = (merge: string, because: string): StoredFinding => ({
    merge,
    what: "not-judged",
    because,
  });
  const pieces = new Map<string, { named: StoredFinding[]; unnamed: number }>();
  for (const { merge, lost } of found) {
    const piece = pieces.get(merge) ?? { named: [], unnamed: 0 };
    for (const file of lost) {
      if (!canBeNamed(file.path)) {
        piece.unnamed += 1;
        continue;
      }
      piece.named.push({
        ...{ merge, what: "lost", path: file.path },
        ...countsOf(file, true),
      });
    }
    pieces.set(merge, piece);
  }
  const lasting = (because: UnjudgedCause): boolean => because !== "too-long";
  const rest = unjudged
    .filter(({ because }) => lasting(because))
    .map(({ merge, because }) => whole(merge, because));
  const kept = [...pieces].map(([merge, piece]) => ({ merge, ...piece }));
  const rows = (): number =>
    rest.length +
    kept.reduce((sum, piece) => sum + piece.named.length + (piece.unnamed > 0 ? 1 : 0), 0);
  // Drop named losses into that merge's count until the list fits. One loss
  // that is the merge's only row cannot shrink the list; it stays named.
  while (rows() > MAX_FINDINGS) {
    const before = rows();
    let donor = kept[0];
    for (const piece of kept) {
      if (donor === undefined || piece.named.length >= donor.named.length) donor = piece;
    }
    const path = donor?.named.pop();
    if (donor === undefined || path === undefined) break;
    donor.unnamed += 1;
    if (rows() >= before && donor.named.length > 0) {
      const again = donor.named.pop();
      if (again !== undefined) donor.unnamed += 1;
    }
    if (rows() >= before) break;
  }
  const blocking: StoredFinding[] = [];
  for (const piece of kept) {
    blocking.push(...piece.named);
    if (piece.unnamed > 0)
      blocking.push({ merge: piece.merge, what: "unnamed", left: piece.unnamed });
  }
  blocking.push(...rest);
  const capped =
    blocking.length > MAX_FINDINGS
      ? [...blocking.slice(0, MAX_FINDINGS - 1), { merge: "", what: "more" }]
      : blocking;
  const said: StoredFinding[] = found.flatMap((one) => [
    ...one.unsure.map((file) => ({
      ...{ merge: one.merge, what: "unsure", path: file.path },
      ...countsOf(file, false),
    })),
    ...one.gone.map((path) => ({ merge: one.merge, what: "gone", path })),
  ]);
  const named = limitLines(capped);
  const timedOut = unjudged.some(({ because }) => because === "too-long");
  const lostSomething = found.some((one) => one.lost.length > 0);
  const outcome = timedOut
    ? lostSomething
      ? "blocked"
      : "unreadable"
    : named.length === 0
      ? "clean"
      : "blocked";
  return {
    outcome,
    remember: !timedOut,
    findings: [...named, ...said.slice(0, Math.max(0, MAX_FINDINGS - named.length))],
  };
}

/** More paths than this are not kept: comparing the rest again is cheaper than reading them each time. */
const MAX_KEPT_PATHS = 2000;

const paths = z.array(z.string());
const keptMerge = z.object({
  ...{ merge: z.string(), fromBase: paths, lost: paths.nullable(), settled: paths, gone: paths },
});

/** What of the answers about single merges can be stored, newest merge first. One left out is compared again. */
export function keptMerges(judged: readonly JudgedMerge[]): z.infer<typeof keptMerge>[] {
  let room = MAX_KEPT_PATHS;
  return judged.flatMap(({ merge, fromBase, lost, settled, gone }) => {
    const named = [...(lost ?? []), ...settled, ...gone];
    if (named.length > room || !named.every(canBeNamed)) return [];
    room -= named.length;
    const copy = { merge, fromBase: [...fromBase], settled: [...settled], gone: [...gone] };
    return [{ ...copy, lost: lost === null ? null : [...lost] }];
  });
}

/** Reads what {@link keptMerges} stored. Anything else is nothing: the merges are then compared again. */
export function knownMerges(stored: unknown): readonly JudgedMerge[] {
  const read = z.array(keptMerge).safeParse(stored);
  return read.success ? read.data : [];
}

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** The missing lines as stored: at most the bound, and each one jsonb can hold. */
const linesOf = (value: unknown): readonly string[] | null => {
  if (!Array.isArray(value) || value.length > MISSING_SHOWN.lines) return null;
  const lines: string[] = [];
  for (const line of value) {
    if (typeof line !== "string" || line.length > MISSING_SHOWN.chars || NOT_IN_JSONB.test(line)) {
      return null;
    }
    lines.push(line);
  }
  return lines;
};

/** The findings of {@link judgeBaseMerges} as the gate reads them. One that says something else counts as `more`. */
export function baseChangesOf(findings: readonly StoredFinding[]): readonly BaseChange[] {
  return findings.map((finding): BaseChange => {
    const { merge, what, path, because } = finding;
    if (typeof merge === "string" && merge !== "") {
      if ((what === "lost" || what === "unsure") && typeof path === "string") {
        const found = count(finding["found"]);
        const distinctive = count(finding["distinctive"]);
        const missing = linesOf(finding["missing"]);
        if (found === null || distinctive === null || missing === null) return { what: "more" };
        const compared = count(finding["compared"]);
        const total = count(finding["lines"]);
        const looked =
          compared !== null && total !== null && compared < total ? { compared, lines: total } : {};
        return { merge, what, path, found, distinctive, missing, ...looked };
      }
      if (what === "gone" && typeof path === "string") return { merge, what, path };
      if (what === "unnamed") {
        const left = count(finding["left"]);
        if (left !== null && left >= 1) return { merge, what, left };
      }
      if (what === "not-judged" && typeof because === "string") return { merge, what, because };
    }
    return { what: "more" };
  });
}

/**
 * Whether the code host says that no commit of the pull request is a merge,
 * so there is nothing to check out for. False when it does not say.
 *
 * @throws what the code host threw; a list that is cut off is an error, too
 */
export async function hasNoMerge(host: Pick<CodeHost, "prs">, pull: PullRequest): Promise<boolean> {
  const commits = await host.prs.commits?.(pull);
  return commits?.every(({ parents }) => parents.length < 2) ?? false;
}
