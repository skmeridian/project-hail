import { isDigest, maintains } from "./facts.js";
import type { AccountRole, Read } from "./facts.js";

/** What was known about one issue when the host asked whether to build it. */
export interface BuildFacts {
  /** Whether the repository has switched building on. */
  readonly enabled: boolean;
  /** Whether the issue is open. */
  readonly open: Read<boolean>;
  /** Whether the configured build label is on the issue. */
  readonly labelOn: Read<boolean>;
  /** Who set that label. */
  readonly appliedBy: Read<AccountRole>;
  /** Digest of the title and the body now. */
  readonly digest: Read<string>;
  /** Complete host history ruling; unreadable is no consent. */
  readonly optInHistory: Read<
    { readonly state: "stands"; readonly digest: string } | { readonly state: "needs-label" }
  >;
  /** Digest of the plan, or null when no plan has been made yet. */
  readonly plannedDigest: Read<string | null>;
  /** Parent opt-in for a part, or null when this issue is not a part. */
  readonly parentConsent: Read<{
    /** Whether the parent issue is open. */
    readonly open: boolean;
    readonly labelOn: boolean;
    /** The recorded actor of the parent's opt-in, never the child's label actor. */
    readonly appliedBy: AccountRole;
    /** The child issue was created by Hail's own account id. */
    readonly childCreatorId: string;
    readonly hailAccountIds: readonly string[];
    /** Marker recorded on the child matches the parent's marker. */
    readonly childMarker: string;
    readonly parentMarker: string;
  } | null>;
  /** Whether this issue already has an open pull request. */
  readonly openPullRequest: Read<
    "none" | { readonly state: "open"; readonly number: number } | "unread"
  >;
}

export type BuildCode =
  | "go"
  | "off"
  | "closed"
  | "label-gone"
  | "not-opted-in"
  | "parent-gone"
  | "parent-closed"
  | "parent-not-opted-in"
  | "not-a-part"
  | "text-changed"
  | "plan-outdated"
  | "has-pull-request"
  | "unread";

/** Whether a build may go on. `stopped` means an opt-in was withdrawn. */
export interface BuildRuling {
  readonly outcome: "go" | "not yet" | "stopped";
  /** Which rule spoke. A caller branches on it, never on the sentence. */
  readonly code: BuildCode;
  /** Plain words. No title, description or label text. */
  readonly reason: string;
}

const notYet = (reason: string, code: BuildCode = "unread"): BuildRuling => ({
  outcome: "not yet",
  code,
  reason,
});
const stopped = (reason: string, code: BuildCode): BuildRuling => ({
  outcome: "stopped",
  code,
  reason,
});
const go = (reason: string): BuildRuling => ({ outcome: "go", code: "go", reason });

/**
 * Whether this issue may be built. Unreadable facts wait. A root issue needs
 * a maintainer's label; a child uses the recorded parent opt-in and Hail's
 * creator id plus marker. The opt-in binds to the title and body digest.
 */
export function mayBuild(facts: BuildFacts): BuildRuling {
  if (facts.enabled !== true) return notYet("Building is off for this repository.", "off");
  if (!facts.open.ok) return notYet("The issue could not be read.");
  if (!facts.open.value) return notYet("The issue is not open.", "closed");
  if (!facts.parentConsent.ok) return notYet("The parent's opt-in could not be read.");
  if (!facts.openPullRequest.ok || facts.openPullRequest.value === "unread")
    return notYet("Whether this issue has a pull request could not be read.");
  const pullRequest = facts.openPullRequest.value;
  if (facts.parentConsent.value === null) {
    if (!facts.labelOn.ok) return notYet("The build label could not be read.");
    if (!facts.labelOn.value) return notYet("The build label is not on the issue.", "label-gone");
    if (!facts.appliedBy.ok) return notYet("Who set the build label could not be read.");
    if (!maintains(facts.appliedBy.value))
      return notYet("The build label was not set by a maintainer.", "not-opted-in");
  }
  if (facts.parentConsent.value !== null) {
    if (!facts.parentConsent.value.open) {
      const afterClose = judgeChildAfterParentClose({ ok: true, value: pullRequest });
      if (afterClose.outcome === "wait") return notYet(afterClose.reason);
      if (afterClose.outcome === "stop") return stopped(afterClose.reason, "parent-closed");
    }
    if (!facts.parentConsent.value.labelOn && pullRequest === "none")
      return stopped(
        "The parent opt-in was removed, so this child stops until it has a pull request.",
        "parent-gone",
      );
    if (!maintains(facts.parentConsent.value.appliedBy))
      return stopped("The parent label was not set by a maintainer.", "parent-not-opted-in");
    if (
      !facts.parentConsent.value.hailAccountIds.includes(
        facts.parentConsent.value.childCreatorId,
      ) ||
      facts.parentConsent.value.childMarker === "" ||
      facts.parentConsent.value.childMarker !== facts.parentConsent.value.parentMarker
    )
      return stopped("The child was not created by Hail with the parent's marker.", "not-a-part");
  }
  if (!facts.optInHistory.ok) return notYet("The issue edit history could not be read.");
  if (facts.optInHistory.value.state === "needs-label")
    return stopped(
      "The issue text changed after opt-in, so a new label is needed.",
      "text-changed",
    );
  if (
    !facts.digest.ok ||
    !isDigest(facts.digest.value) ||
    !isDigest(facts.optInHistory.value.digest) ||
    facts.digest.value !== facts.optInHistory.value.digest
  )
    return stopped(
      "The issue text is not the text the opt-in stands for, so a new label is needed.",
      "text-changed",
    );
  // Before the plan's age: an open pull request leaves nothing to plan again.
  if (typeof pullRequest === "object")
    return stopped(
      `This issue already has open pull request #${String(pullRequest.number)}.`,
      "has-pull-request",
    );
  if (
    !facts.plannedDigest.ok ||
    (facts.plannedDigest.value !== null &&
      (!isDigest(facts.plannedDigest.value) || facts.plannedDigest.value !== facts.digest.value))
  )
    return notYet(
      "A maintainer changed the issue text after planning, so the plan is made again.",
      "plan-outdated",
    );
  return go("The complete edit history shows that the opt-in stands for this issue text.");
}

/** What parent closure does to one child issue. */
export type ParentCloseRuling =
  | { readonly outcome: "stop"; readonly notice: true; readonly reason: string }
  | { readonly outcome: "continue"; readonly notice: false; readonly reason: string }
  | { readonly outcome: "wait"; readonly notice: false; readonly reason: string };

/** A child issue without a pull request stops; an open pull request continues. */
export function judgeChildAfterParentClose(
  pullRequest: Read<"none" | { readonly state: "open"; readonly number: number }>,
): ParentCloseRuling {
  if (!pullRequest.ok)
    return {
      outcome: "wait",
      notice: false,
      reason: "Whether the child has a pull request could not be read, so it waits.",
    };
  if (typeof pullRequest.value === "object" && pullRequest.value.state === "open")
    return {
      outcome: "continue",
      notice: false,
      reason: `Child pull request #${String(pullRequest.value.number)} stays in the repository process.`,
    };
  return {
    outcome: "stop",
    notice: true,
    reason:
      "The parent issue closed before this child had a pull request, so the child stops with one notice on the parent.",
  };
}
