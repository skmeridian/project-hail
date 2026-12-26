import type { FixPushOutcome } from "./fixPorts.js";

type Refused = Extract<FixPushOutcome, { kind: "remote-refused" }>;

/** Reason and sentence of the stop when the code host did not take a commit and never will. */
export function remoteRefusedText({ because }: Refused): {
  readonly reason: string;
  readonly why: string;
} {
  return because === "workflow-files"
    ? {
        reason: "workflow-push-refused",
        why: "The code host refused the push, because the new commit holds a version of a workflow file that is on no other branch, and Hail has no permission to push one.",
      }
    : {
        reason: "branch-rule-refused",
        why: "The code host refused the push: one of its rules for this branch does not allow it.",
      };
}
