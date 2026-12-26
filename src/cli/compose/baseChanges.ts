import { createHash } from "node:crypto";

import { MAX_FINDINGS, MAX_TEXT } from "../../core/scanResultsPg.js";
import type { StoredFinding } from "../../core/scanResultsPg.js";
import type { CodeHost, PullRequest } from "../../forge/types.js";
import type { BaseChange } from "../../pipeline/gate/index.js";
import type { JudgedScan } from "../../security/outcome.js";
import type { BaseMerges } from "../../workspace/baseMerges.js";

/** Raise it when merges are compared in another way: older results then no longer count. */
const COMPARISON_VERSION = 1;

/** Identifies how the merges of the base are compared, and the files that are left out. */
export function baseChangesDigest(lockfiles: readonly string[]): string {
  const value = JSON.stringify([COMPARISON_VERSION, "base-changes", lockfiles]);
  return createHash("sha256").update(value).digest("hex");
}

/** Whether a stored finding says exactly this path. Git's output that is no UTF-8 has lost its bytes. */
const canBeNamed = (path: string): boolean =>
  path.length <= MAX_TEXT && !/[\0\uFFFD]|\p{Surrogate}/u.test(path);

/**
 * What the comparison of the merges comes to. `blocked`: a change of the base
 * is missing, or a merge could not be judged and never will be.
 *
 * Invariant: what is stored is complete or says that it is not. A merge whose
 * files cannot all be named exactly is in it as one that was not judged; when
 * even the merges are too many, the last entry is `more`.
 */
export function judgeBaseMerges({ found, unjudged }: BaseMerges): JudgedScan {
  const whole = (merge: string, because: string) => [{ merge, what: "not-judged", because }];
  const named = (few: boolean): StoredFinding[] =>
    found.flatMap(({ merge, lost }) => {
      if (!lost.every(canBeNamed)) return whole(merge, "path-not-readable");
      if (few && lost.length > 1) return whole(merge, "too-many-files");
      return lost.map((path) => ({ merge, what: "lost", path }));
    });
  const rest = unjudged.flatMap(({ merge, because }) => whole(merge, because));
  const all = [...named(false), ...rest];
  const blocking = all.length <= MAX_FINDINGS ? all : [...named(true), ...rest];
  if (blocking.length > MAX_FINDINGS) {
    const kept = blocking.slice(0, MAX_FINDINGS - 1);
    return { outcome: "blocked", findings: [...kept, { merge: "", what: "more" }] };
  }
  // These stop nothing, so they only take the room that is left.
  const gone = found.flatMap(({ merge, gone: paths }) =>
    paths.map((path) => ({ merge, what: "gone", path })),
  );
  return {
    outcome: blocking.length === 0 ? "clean" : "blocked",
    findings: [...blocking, ...gone.slice(0, MAX_FINDINGS - blocking.length)],
  };
}

/** The findings of {@link judgeBaseMerges} as the gate reads them. One that says something else counts as `more`. */
export function baseChangesOf(findings: readonly StoredFinding[]): readonly BaseChange[] {
  return findings.map(({ merge, what, path, because }): BaseChange => {
    if (typeof merge === "string" && merge !== "") {
      if ((what === "lost" || what === "gone") && typeof path === "string") {
        return { merge, what, path };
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
