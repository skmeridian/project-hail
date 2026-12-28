import { atMillis, maintains } from "./facts.js";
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
  /** When that label was set. */
  readonly optedInAt: Read<string>;
  /** Digest of the title and the body now. */
  readonly digest: Read<string>;
  /** Digest of the title and the body when the label was set. The opt-in binds to it. */
  readonly optedDigest: Read<string>;
  /**
   * The last edit of the title or the description, or null when there has
   * been none. `by` is who edited it.
   */
  readonly textEdit: Read<{ readonly at: string; readonly by: Read<AccountRole> } | null>;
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
  if (!facts.appliedBy.ok) return notYet("Who set the build label could not be read.");
  if (!maintains(facts.appliedBy.value)) {
    return notYet("The build label was not set by a maintainer.");
  }
  if (!facts.optedInAt.ok) return notYet("When the build label was set could not be read.");
  const optedIn = atMillis(facts.optedInAt.value);
  if (optedIn === null) return notYet("When the build label was set could not be read.");
  if (!facts.digest.ok || !facts.optedDigest.ok) return notYet("The issue text could not be read.");
  const digest = facts.digest.value;
  const optedDigest = facts.optedDigest.value;
  if (
    digest === "" ||
    optedDigest === "" ||
    digest !== digest.trim() ||
    optedDigest !== optedDigest.trim()
  ) {
    return notYet("The issue text could not be read.");
  }
  if (digest !== optedDigest) {
    return stopped("The issue text is not the text that was opted in, so a new opt-in is needed.");
  }
  if (!facts.textEdit.ok) return notYet("The issue text could not be read.");

  const edit = facts.textEdit.value;
  if (edit === null) {
    return go("A maintainer set the build label, and the issue text is still the one from then.");
  }
  const edited = atMillis(edit.at);
  if (edited === null) return notYet("The issue text could not be read.");
  if (edited <= optedIn) {
    return go("A maintainer set the build label, and the issue text is still the one from then.");
  }
  if (!edit.by.ok) {
    return stopped(
      "The issue text was edited after the opt-in and who edited it could not be read, so a new opt-in is needed.",
    );
  }
  if (!maintains(edit.by.value)) {
    return stopped(
      "The issue text was edited after the opt-in by somebody who is not a maintainer, so a new opt-in is needed.",
    );
  }
  return go("A maintainer set the build label, and a maintainer edited the issue text after that.");
}
