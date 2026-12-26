/** The last look at the remote before a push: where the branch is, and whether it is the default branch. */
import type { PushViolation } from "./policy.js";

/** What the remote says about the branch of a push. */
export interface RemoteBranch {
  /** The commit the branch is at, or null when the remote does not list it. */
  readonly head: string | null;
  /** Why nothing may be pushed to it, or null. */
  readonly refusal: PushViolation | null;
}

/** The arguments of the one question that answers both. */
export const remoteBranchArgs = (url: string, branch: string): readonly string[] => [
  ...["ls-remote", "--symref", "--", url],
  ...[`refs/heads/${branch}`, "HEAD"],
];

/**
 * Reads the answer to {@link remoteBranchArgs}. Pure.
 *
 * Invariant: Hail pushes nothing to the default branch, and a remote that
 * does not say which one that is counts as one that said it is this branch.
 * Names are compared whole: the remote also lists refs that only end alike.
 */
export function readRemoteBranch(lines: readonly string[], branch: string): RemoteBranch {
  const ref = `refs/heads/${branch}`;
  let head: string | null = null;
  let defaultRef: string | null = null;
  for (const line of lines) {
    const [value = "", name = ""] = line.replace(/\r$/u, "").split("\t");
    if (value.startsWith("ref: ")) {
      if (name === "HEAD") defaultRef = value.slice("ref: ".length).trim();
    } else if (name === ref) head = value;
  }
  if (defaultRef === null || !defaultRef.startsWith("refs/heads/")) {
    const detail = "the remote does not say which branch is its default branch";
    return { head, refusal: { rule: "default-branch-unknown", action: "refuse", detail } };
  }
  if (defaultRef === ref) {
    const detail = "the branch is the default branch of the repository";
    return { head, refusal: { rule: "default-branch", action: "refuse", detail } };
  }
  return { head, refusal: null };
}
