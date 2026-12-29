import { isDigest, maintains } from "./facts.js";
import type { AccountRole, Read } from "./facts.js";

/**
 * What the host read again, directly before a push. A stored build is the
 * only thing this can publish. Nothing here starts a build.
 */
export interface PushFacts {
  /** Facts still unread, with the time each first became unread. */
  readonly unreadFacts: Read<readonly { readonly name: string; readonly since: number }[]>;
  /** `build.unread_wait` in milliseconds. */
  readonly unreadWait: number;
  /** A finished build is stored. False: there is nothing to publish. */
  readonly stored: Read<boolean>;
  readonly issueOpen: Read<boolean>;
  readonly enabled: Read<boolean>;
  readonly cancelled: Read<boolean>;
  readonly labelOn: Read<boolean>;
  readonly appliedBy: Read<AccountRole>;
  /** Digest of the title and the body now. */
  readonly digest: Read<string>;
  /** Complete edit-history ruling supplied by the host. */
  readonly optInHistory: Read<
    { readonly state: "stands"; readonly digest: string } | { readonly state: "needs-label" }
  >;
  /** Parent consent required for a child issue; null for a root issue. */
  readonly parentConsent: Read<null | {
    readonly labelOn: boolean;
    readonly appliedBy: AccountRole;
    readonly digest: string;
    readonly historyState: "stands" | "needs-label" | "unread";
    readonly historyDigest: string | null;
  }>;
  /** Digest of the text the stored build was planned from. Null when no plan is stored, which stops. */
  readonly plannedDigest: Read<string | null>;
  readonly held: Read<boolean>;
  /**
   * Deduplicated by pull request number and excludes this stored build.
   * Builds waiting for a place count only when starting a new build.
   */
  readonly openCount: Read<number>;
  /** `build.max_open_prs`. */
  readonly maxOpenPrs: number;
  /** When the current wait for a place began and the time now. */
  readonly waitBeganAt: Read<number | null>;
  readonly now: Read<number>;
  /** `build.place_notice_after`, in milliseconds. */
  readonly placeNoticeAfter: number;
  readonly placeNoticeSent: Read<boolean>;
  /** A pull request already exists for this issue. */
  readonly pullRequest: Read<boolean>;
  /**
   * A file this stored build changes has changed on the base. Any other
   * move of the base does not, on its own, count.
   */
  readonly changedFileOnBase: Read<boolean>;
  /**
   * The check configuration has changed on the base. Together with
   * `changedFileOnBase`, this is the only move that counts.
   */
  readonly checkConfigOnBase: Read<boolean>;
  /** How often this stored build was checked again. */
  readonly rechecked: number;
  /**
   * How many of those checks are allowed. The host passes the configured
   * limit. At the limit a clean merge is published.
   */
  readonly maxRechecks: number;
  /**
   * The stored build still merges cleanly onto the base. Read only when
   * `rechecked` has reached `maxRechecks`.
   */
  readonly mergesCleanly: Read<boolean>;
  /** The stored build changes a file. False is a normal empty result. */
  readonly changed: Read<boolean>;
}

/** What the host does with a stored build. None of these starts another build. */
export type PushRuling =
  | { readonly outcome: "publish"; readonly reason: string }
  | {
      readonly outcome: "wait for a place";
      readonly notice: boolean;
      readonly blocks: false;
      readonly reason: string;
    }
  | { readonly outcome: "wait"; readonly blocks: false; readonly reason: string }
  | {
      readonly outcome: "stop";
      readonly free: true;
      readonly notice: true;
      readonly reason: string;
    }
  | { readonly outcome: "check again"; readonly reason: string }
  | {
      readonly outcome: "no change";
      readonly notice: true;
      readonly free: true;
      readonly reason: string;
    };

/** Whether the pull request is opened ready for review or as a draft. */
export interface OpenState {
  readonly state: "ready" | "draft";
  readonly reason: string;
}

const stop = (reason: string): PushRuling => ({
  outcome: "stop",
  free: true,
  notice: true,
  reason,
});

const whole = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

const usableCap = (value: number): boolean => Number.isSafeInteger(value) && value >= 1;

/** A digest the host computed: non-empty, with no surrounding blank. */
function digestOf(read: Read<string>): string | null {
  if (!read.ok) return null;
  const value = read.value;
  if (!isDigest(value)) return null;
  return value;
}

/** Yes only when a changed file, or the check configuration, changed on the base. */
function baseCounts(facts: PushFacts): "yes" | "no" | "unread" {
  if (!facts.changedFileOnBase.ok || !facts.checkConfigOnBase.ok) return "unread";
  return facts.changedFileOnBase.value || facts.checkConfigOnBase.value ? "yes" : "no";
}

/**
 * Ready for review where a review is required, and a draft otherwise. An
 * unreadable answer stays a draft. Nothing calls this yet.
 */
export function pullRequestState(reviewRequired: Read<boolean>): OpenState {
  if (!reviewRequired.ok || !reviewRequired.value) {
    const reason = reviewRequired.ok
      ? "No review is required, so the pull request is a draft."
      : "Whether a review is required could not be read, so the pull request stays a draft.";
    return { state: "draft", reason };
  }
  return {
    state: "ready",
    reason: "A review is required, so the pull request is ready for review.",
  };
}

/**
 * What to do with a stored build, from facts read again immediately before
 * the push. The base counts as moved only when a file the build changed, or
 * the check configuration, changed on it. That is checked again until
 * `rechecked` reaches its limit, then published when it still merges
 * cleanly, or stopped with one notice when it does not. A stored build is
 * never built again. Nothing calls this yet.
 */
export function judgeBeforePush(facts: PushFacts): PushRuling {
  const parent = facts.parentConsent.ok ? facts.parentConsent.value : null;
  if (facts.cancelled.ok && facts.cancelled.value) return stop("The build was cancelled.");
  if (facts.issueOpen.ok && !facts.issueOpen.value) return stop("The issue is not open.");
  if (facts.labelOn.ok && !facts.labelOn.value) return stop("The build label is not on the issue.");
  if (facts.enabled.ok && !facts.enabled.value) return stop("Building is off for this repository.");
  if (
    parent !== null &&
    parent.historyState !== "unread" &&
    (!parent.labelOn ||
      !maintains(parent.appliedBy) ||
      parent.historyState !== "stands" ||
      !isDigest(parent.digest) ||
      parent.historyDigest === null ||
      !isDigest(parent.historyDigest) ||
      parent.digest !== parent.historyDigest)
  )
    return stop("The parent's opt-in no longer stands, so this child is not published.");
  if (!facts.unreadFacts.ok)
    return {
      outcome: "wait",
      blocks: false,
      reason: "Unread facts could not be read yet, so this waits and reads again.",
    };
  const isUnreadRead = (value: unknown): boolean =>
    typeof value === "object" && value !== null && "ok" in value && value.ok === false;
  const baseMoved = baseCounts(facts);
  const mergeCheckNeeded =
    baseMoved === "yes" &&
    usableCap(facts.maxRechecks) &&
    whole(facts.rechecked) &&
    facts.rechecked >= facts.maxRechecks;
  const placeWait =
    facts.openCount.ok &&
    whole(facts.openCount.value) &&
    usableCap(facts.maxOpenPrs) &&
    facts.openCount.value >= facts.maxOpenPrs;
  const directUnread = Object.entries(facts)
    .filter(([name, value]) => {
      if (name === "unreadFacts" || !isUnreadRead(value)) return false;
      if (name === "mergesCleanly") return mergeCheckNeeded;
      // A child follows its parent's opt-in; who set its own label is not asked.
      if (name === "appliedBy") return parent === null;
      if (name === "waitBeganAt" || name === "placeNoticeSent") return placeWait;
      return true;
    })
    .map(([name]) => name);
  const unread =
    facts.parentConsent.ok &&
    facts.parentConsent.value !== null &&
    facts.parentConsent.value.historyState === "unread"
      ? [...directUnread, "parentConsent.history"]
      : directUnread;
  if (unread.length > 0) {
    if (
      !facts.now.ok ||
      !Number.isFinite(facts.now.value) ||
      !Number.isSafeInteger(facts.unreadWait) ||
      facts.unreadWait < 1
    )
      return {
        outcome: "wait",
        blocks: false,
        reason: `The ${unread[0] ?? "required fact"} is unread, so this waits and reads again.`,
      };
    for (const name of unread) {
      const since = facts.unreadFacts.value.find((item) => item.name === name)?.since;
      if (since === undefined || !Number.isFinite(since))
        return {
          outcome: "wait",
          blocks: false,
          reason: `The ${name} is unread, so this waits and reads again.`,
        };
      if (facts.now.value - since >= facts.unreadWait)
        return stop(`The ${name} could not be read within the configured wait, so this stops.`);
    }
    return {
      outcome: "wait",
      blocks: false,
      reason: `The ${unread[0] ?? "required fact"} is unread, so this waits and reads again.`,
    };
  }

  if (!facts.issueOpen.ok) return stop("Whether the issue is open could not be read.");
  if (!facts.issueOpen.value) return stop("The issue is not open.");
  if (!facts.enabled.ok) return stop("Whether building is enabled could not be read.");
  if (!facts.enabled.value) return stop("Building is off for this repository.");
  if (!facts.cancelled.ok) return stop("Whether the build was cancelled could not be read.");
  if (facts.cancelled.value) return stop("The build was cancelled.");
  if (!facts.parentConsent.ok)
    return {
      outcome: "wait",
      blocks: false,
      reason: "The parent's opt-in could not be read, so this waits and reads again.",
    };
  const parentConsent = facts.parentConsent.value;
  if (parentConsent !== null && parentConsent.historyState === "unread")
    return {
      outcome: "wait",
      blocks: false,
      reason: "The parent's edit history could not be read, so this waits and reads again.",
    };
  if (
    parentConsent !== null &&
    (!parentConsent.labelOn ||
      !maintains(parentConsent.appliedBy) ||
      parentConsent.historyState !== "stands" ||
      !isDigest(parentConsent.digest) ||
      parentConsent.historyDigest === null ||
      !isDigest(parentConsent.historyDigest) ||
      parentConsent.digest !== parentConsent.historyDigest)
  )
    return stop("The parent's opt-in no longer stands, so this child is not published.");
  if (!facts.labelOn.ok) return stop("The build label could not be read.");
  if (!facts.labelOn.value) return stop("The build label is not on the issue.");
  if (parentConsent === null && (!facts.appliedBy.ok || !maintains(facts.appliedBy.value))) {
    return stop("The build label was not set by a maintainer.");
  }
  const digest = digestOf(facts.digest);
  if (!facts.optInHistory.ok) return stop("The issue edit history could not be read.");
  if (facts.optInHistory.value.state === "needs-label")
    return stop("The issue text changed after opt-in, so set the label again.");
  if (digest === null) return stop("The issue text could not be read.");
  if (!isDigest(facts.optInHistory.value.digest) || digest !== facts.optInHistory.value.digest)
    return stop("The opt-in does not stand for the current issue text, so set the label again.");
  if (!facts.plannedDigest.ok || facts.plannedDigest.value === null)
    return stop("The plan of this build could not be read.");
  if (!isDigest(facts.plannedDigest.value) || facts.plannedDigest.value !== digest)
    return stop("The issue text changed after planning, so set the label again.");
  if (!facts.held.ok) return stop("Whether the issue is held could not be read.");
  if (!facts.pullRequest.ok)
    return stop("Whether this issue has a pull request could not be read.");
  if (facts.pullRequest.value) return stop("This issue already has a pull request.");
  if (!facts.stored.ok || !facts.stored.value) {
    return stop("There is no stored build to publish, and a build is not started from here.");
  }
  if (facts.held.value)
    return {
      outcome: "wait",
      blocks: false,
      reason: "The issue is held, so the stored build waits.",
    };
  if (!usableCap(facts.maxOpenPrs)) return stop("The limit on open pull requests is not usable.");
  if (!facts.openCount.ok || !whole(facts.openCount.value)) {
    return stop("The number of open pull requests could not be read.");
  }
  if (facts.openCount.value >= facts.maxOpenPrs) {
    if (
      !facts.now.ok ||
      !facts.waitBeganAt.ok ||
      !Number.isFinite(facts.now.value) ||
      (facts.waitBeganAt.value !== null && !Number.isFinite(facts.waitBeganAt.value)) ||
      !Number.isSafeInteger(facts.placeNoticeAfter) ||
      facts.placeNoticeAfter < 1
    )
      return stop("The wait for a place could not be read.");
    if (!facts.placeNoticeSent.ok)
      return stop("Whether the wait notice was already sent could not be read.");
    const elapsed =
      facts.waitBeganAt.value !== null &&
      facts.now.value - facts.waitBeganAt.value >= facts.placeNoticeAfter;
    const notice = elapsed && !facts.placeNoticeSent.value;
    const reason = notice
      ? "There is no room for another pull request. This is the one notice, and the stored build waits."
      : "There is no room for another pull request, so the stored build waits.";
    return { outcome: "wait for a place", notice, blocks: false, reason };
  }
  const moved = baseCounts(facts);
  if (moved === "unread") return stop("The base could not be read.");
  let atLimit = false;
  if (moved === "yes") {
    if (!usableCap(facts.maxRechecks) || !whole(facts.rechecked)) {
      return stop("The recheck limit is not usable.");
    }
    if (facts.rechecked < facts.maxRechecks) {
      return {
        outcome: "check again",
        reason: "The base moved, so the stored build is checked again and is not built again.",
      };
    }
    if (!facts.mergesCleanly.ok || facts.mergesCleanly.value !== true) {
      const reason = facts.mergesCleanly.ok
        ? "The recheck limit is reached and the build does not merge cleanly, so this stops."
        : "Whether the build merges cleanly could not be read, so this stops.";
      return stop(reason);
    }
    atLimit = true;
  }
  if (!facts.changed.ok) return stop("The change could not be read.");
  if (!facts.changed.value) {
    return {
      outcome: "no change",
      notice: true,
      free: true,
      reason:
        "The build changed nothing. That is a normal result: one notice, and it is not published.",
    };
  }
  if (atLimit) {
    return {
      outcome: "publish",
      reason:
        "The recheck limit is reached and the build still merges cleanly, so it is published. CI and the review judge the rest.",
    };
  }
  return { outcome: "publish", reason: "The stored build can be published." };
}
