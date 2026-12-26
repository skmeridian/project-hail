import type { CodeHost, PrRef } from "../../forge/types.js";
import type { FixPushOutcome } from "./fixPorts.js";

type Refused = Extract<FixPushOutcome, { kind: "remote-refused" }>;

/** What a push the code host did not take means for the job. */
export type RefusedPush =
  /** The pull request is, or may be, in a merge queue: the same push works once it is out. */
  | { readonly kind: "wait"; readonly reason: "in-merge-queue" | "merge-queue-unknown" }
  /** It will never be taken: reason and sentence of the one notice. */
  | { readonly kind: "final"; readonly reason: string; readonly why: string };

const FINAL: Readonly<
  Record<Exclude<Refused["because"], "merge-queue">, readonly [string, string]>
> = {
  "workflow-files": [
    "workflow-push-refused",
    "The code host refused the push, because the new commit holds a version of a workflow file that is on no other branch, and Hail has no permission to push one.",
  ],
  "email-address": [
    "email-push-refused",
    "The code host refuses the e-mail address the commits are made with. The address of the bot must be one that the code host accepts.",
  ],
  "secret-found": [
    "secret-push-refused",
    "The code host refused the push, because it found something that looks like a secret in the commit. A person must look at it.",
  ],
  "branch-rules": [
    "branch-rule-refused",
    "The code host refused the push: one of its rules for this branch does not allow it.",
  ],
};

/**
 * Decides how a push the code host refused goes on, for a fix and for an update.
 *
 * Invariant: a branch takes no push while its pull request is in a merge
 * queue, and the refusal looks like that of a rule. So the entry is read
 * before a rule is called final, and an entry that cannot be read counts as
 * queued.
 */
export async function refusedPush(
  host: Pick<CodeHost, "mergeQueue">,
  pr: PrRef,
  { because }: Refused,
): Promise<RefusedPush> {
  if (because === "merge-queue") return { kind: "wait", reason: "in-merge-queue" };
  if (because === "branch-rules" && host.mergeQueue !== undefined) {
    try {
      if ((await host.mergeQueue.entry(pr)) !== null) {
        return { kind: "wait", reason: "in-merge-queue" };
      }
    } catch {
      return { kind: "wait", reason: "merge-queue-unknown" };
    }
  }
  const [reason, why] = FINAL[because];
  return { kind: "final", reason, why };
}
