/**
 * Why a remote does not take a commit, where asking again cannot help.
 *
 * - `workflow-files`: the commit adds or changes a workflow file, and the
 *   credential may not push one. A merge does that as well, when both sides
 *   changed the file.
 * - `branch-rules`: a rule or a hook of the code host does not allow the push.
 */
export type RemoteRefusal = "workflow-files" | "branch-rules";

/** Git's own line for a branch the remote did not take, with the remote's reason in brackets. */
const REJECTED = /^ ! \[remote rejected\] .*? \((.+)\)\r?$/mu;

const REASONS: readonly (readonly [RegExp, RemoteRefusal])[] = [
  [/^refusing to allow .* to create or update workflow /u, "workflow-files"],
  [
    /^(?:protected branch hook declined|push declined due to repository rule violations|pre-receive hook declined|hook declined)$/u,
    "branch-rules",
  ],
];

/**
 * Reads from what a failed `git push` printed whether the remote said no for
 * good, or returns null. Pure.
 *
 * Invariant: a closed list. Any other answer, such as a server error or a
 * lock on the branch, is null and stays a failure that is tried again. The
 * remote's text is only compared and never handed on.
 */
export function remoteRefusal(stderr: string): RemoteRefusal | null {
  const reason = REJECTED.exec(stderr)?.[1];
  if (reason === undefined) return null;
  return REASONS.find(([pattern]) => pattern.test(reason))?.[1] ?? null;
}
