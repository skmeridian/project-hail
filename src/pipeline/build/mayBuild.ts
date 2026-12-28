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
    readonly labelOn: boolean;
    /** The maintainer recorded with the parent issue's opt-in. */
    readonly maintainer: AccountRole;
  } | null>;
  /** An open pull request makes child work proceed under its own label. */
  readonly openPullRequest: Read<boolean>;
}

/** Whether a build may go on. `stopped` means an opt-in was withdrawn. */
export interface BuildRuling {
  readonly outcome: "go" | "not yet" | "stopped";
  /** Plain words. No title, description or label text. */
  readonly reason: string;
}

const notYet = (reason: string): BuildRuling => ({ outcome: "not yet", reason });
const stopped = (reason: string): BuildRuling => ({ outcome: "stopped", reason });
const go = (reason: string): BuildRuling => ({ outcome: "go", reason });

/**
 * Whether this issue may be built. Everything unknown or unreadable is no.
 * Only a maintainer's label counts. The opt-in binds to the digest of the
 * title and the body at that time. Text edited after that opt-in by anybody
 * else needs a new opt-in. Nothing calls this yet.
 */
export function mayBuild(facts: BuildFacts): BuildRuling {
  if (facts.enabled !== true) return notYet("Building is off for this repository.");
  if (!facts.open.ok) return notYet("The issue could not be read.");
  if (!facts.open.value) return notYet("The issue is not open.");
  if (!facts.labelOn.ok) return notYet("The build label could not be read.");
  if (!facts.labelOn.value) return notYet("The build label is not on the issue.");
  if (!facts.appliedBy.ok || !maintains(facts.appliedBy.value))
    return notYet("The build label was not set by a maintainer.");
  if (!facts.openPullRequest.ok)
    return notYet("Whether this issue has a pull request could not be read.");
  if (!facts.parentConsent.ok) return notYet("The parent's opt-in could not be read.");
  if (facts.parentConsent.value !== null) {
    if (
      !facts.parentConsent.value.labelOn &&
      !(facts.openPullRequest.ok && facts.openPullRequest.value)
    )
      return stopped(
        "The parent opt-in was removed, so this child stops until it has a pull request.",
      );
    if (!maintains(facts.parentConsent.value.maintainer))
      return notYet("The maintainer recorded with the parent opt-in could not be read.");
  }
  if (!facts.optInHistory.ok) return notYet("The issue edit history could not be read.");
  if (facts.optInHistory.value.state === "needs-label")
    return stopped("The issue text changed after opt-in, so a new label is needed.");
  if (
    !facts.digest.ok ||
    !isDigest(facts.digest.value) ||
    !isDigest(facts.optInHistory.value.digest) ||
    facts.digest.value !== facts.optInHistory.value.digest
  )
    return stopped(
      "The issue text is not the text the opt-in stands for, so a new label is needed.",
    );
  if (
    !facts.plannedDigest.ok ||
    (facts.plannedDigest.value !== null &&
      (!isDigest(facts.plannedDigest.value) || facts.plannedDigest.value !== facts.digest.value))
  )
    return notYet("A maintainer changed the issue text after planning, so the plan is made again.");
  return go("The complete edit history shows that the opt-in stands for this issue text.");
}
