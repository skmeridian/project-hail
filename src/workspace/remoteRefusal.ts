/**
 * Why a remote did not take a commit.
 *
 * Asking again cannot help with these:
 * - `workflow-files`: the commit adds or changes a workflow file, and the
 *   credential may not push one. A merge does that as well, when both sides
 *   changed the file.
 * - `email-address`: the code host does not accept the address the commit was
 *   made with.
 * - `secret-found`: the code host's own scan found what looks like a secret.
 *
 * With these the caller asks whether the pull request is in a merge queue:
 * - `merge-queue`: the remote named one. The same push works later.
 * - `branch-rules`: a rule or a hook of the code host does not allow the push.
 */
export type RemoteRefusal =
  "workflow-files" | "email-address" | "secret-found" | "merge-queue" | "branch-rules";

/** Git's own line for a branch the remote did not take, with the remote's reason in brackets. */
const REJECTED = /^ ! \[remote rejected\] .*? \((.+)\)\r?$/mu;

const REASONS: readonly (readonly [RegExp, RemoteRefusal])[] = [
  [/^refusing to allow .* to create or update workflow /u, "workflow-files"],
  [/^push declined due to email privacy restrictions$/u, "email-address"],
  [
    /^(?:protected branch hook declined|push declined due to repository rule violations|pre-receive hook declined|hook declined)$/u,
    "branch-rules",
  ],
];

/** The headings of the code host's own secret scan. The lines below them name places and are not read. */
const SECRET = /^remote:[ \t-]*(?:GITHUB PUSH PROTECTION|Push cannot contain secrets)/imu;
/** The remote says the branch waits in a merge queue. Seen in real use, December 2026, over several lines. */
const QUEUED = /has been added to a merge queue|queued for merging/iu;

/** What the remote itself said, as one line: git puts `remote:` before each of its lines. */
const saidByRemote = (stderr: string): string =>
  stderr
    .split(/\r?\n/u)
    .flatMap((line) => (line.startsWith("remote:") ? [line.slice("remote:".length)] : []))
    .join(" ")
    .replace(/\s+/gu, " ");

/**
 * Reads from what a failed `git push` printed why the remote said no, or
 * returns null. Pure.
 *
 * Invariant: a closed list. Any other answer, such as a server error or a
 * lock on the branch, is null and stays a failure that is tried again. The
 * remote's text is only compared and never handed on.
 */
export function remoteRefusal(stderr: string): RemoteRefusal | null {
  const reason = REJECTED.exec(stderr)?.[1];
  if (reason === undefined) return null;
  const found = REASONS.find(([pattern]) => pattern.test(reason))?.[1] ?? null;
  if (found !== "branch-rules") return found;
  if (SECRET.test(stderr)) return "secret-found";
  return QUEUED.test(saidByRemote(stderr)) ? "merge-queue" : found;
}
