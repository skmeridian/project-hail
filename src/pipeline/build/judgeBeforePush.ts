import { maintains } from "./facts.js";
import type { AccountRole, Read } from "./facts.js";

/**
 * What the host read again, directly before a push. A stored build is the
 * only thing this can publish. Nothing here starts a build.
 */
export interface PushFacts {
  /** A finished build is stored. False: there is nothing to publish. */
  readonly stored: Read<boolean>;
  readonly labelOn: Read<boolean>;
  readonly appliedBy: Read<AccountRole>;
  /** Digest of the title and the body now. */
  readonly digest: Read<string>;
  /** Digest of the title and the body when the label was set. */
  readonly optedDigest: Read<string>;
  readonly held: Read<boolean>;
  /**
   * Open pull requests Hail created, from the code host's list plus our own
   * rows, including builds in flight.
   */
  readonly openCount: Read<number>;
  /** `build.max_open_prs`. */
  readonly maxOpenPrs: number;
  /** How many times this stored build has already waited for a place. */
  readonly waited: number;
  /**
   * How many waits are allowed before the one notice. The host passes
   * `build.attempts`. The notice is returned once, when `waited` reaches it.
   */
  readonly maxWaits: number;
  /** A pull request already exists for this issue. */
  readonly pullRequest: Read<boolean>;
  /** The base commit moved after the stored build was checked. */
  readonly baseMoved: Read<boolean>;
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
  | { readonly outcome: "stop"; readonly free: true; readonly reason: string }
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

const stop = (reason: string): PushRuling => ({ outcome: "stop", free: true, reason });

const whole = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

const usableCap = (value: number): boolean => Number.isSafeInteger(value) && value >= 1;

/** A digest the host computed: non-empty, with no surrounding blank. */
function digestOf(read: Read<string>): string | null {
  if (!read.ok) return null;
  const value = read.value;
  if (value === "" || value !== value.trim()) return null;
  return value;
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
 * the push. At the open-pull-request limit the stored build waits, and the
 * one notice comes when the wait reaches its bound. A moved base is checked
 * again. A build that changed nothing is a normal result. A stored build is
 * never built again. Nothing calls this yet.
 */
export function judgeBeforePush(facts: PushFacts): PushRuling {
  if (!facts.labelOn.ok) return stop("The build label could not be read.");
  if (!facts.labelOn.value) return stop("The build label is not on the issue.");
  if (!facts.appliedBy.ok || !maintains(facts.appliedBy.value)) {
    return stop("The build label was not set by a maintainer.");
  }
  const digest = digestOf(facts.digest);
  const opted = digestOf(facts.optedDigest);
  if (digest === null || opted === null) return stop("The issue text could not be read.");
  if (digest !== opted) {
    return stop("The issue text is not the text that was opted in, so a new opt-in is needed.");
  }
  if (!facts.held.ok) return stop("Whether the issue is held could not be read.");
  if (facts.held.value) return stop("The issue is held, so nothing is published.");
  if (!facts.pullRequest.ok)
    return stop("Whether this issue has a pull request could not be read.");
  if (facts.pullRequest.value) return stop("This issue already has a pull request.");
  if (!facts.stored.ok || !facts.stored.value) {
    return stop("There is no stored build to publish, and a build is not started from here.");
  }
  if (!facts.baseMoved.ok) return stop("The base could not be read.");
  if (facts.baseMoved.value) {
    return {
      outcome: "check again",
      reason: "The base moved, so the stored build is checked again and is not built again.",
    };
  }
  if (!facts.changed.ok) return stop("The change could not be read.");
  if (!facts.changed.value) {
    return {
      outcome: "no change",
      notice: true,
      free: true,
      reason:
        "The build changed nothing. That is a normal result: one notice, and it is not tried again.",
    };
  }
  if (!usableCap(facts.maxOpenPrs)) return stop("The limit on open pull requests is not usable.");
  if (!facts.openCount.ok || !whole(facts.openCount.value)) {
    return stop("The number of open pull requests could not be read.");
  }
  if (!usableCap(facts.maxWaits) || !whole(facts.waited)) return stop("The wait is not usable.");
  if (facts.openCount.value >= facts.maxOpenPrs) {
    const notice = facts.waited === facts.maxWaits;
    const reason = notice
      ? "There is no room for another pull request. This is the one notice, and the stored build waits and is not built again."
      : "There is no room for another pull request, so the stored build waits and is not built again.";
    return { outcome: "wait for a place", notice, blocks: false, reason };
  }
  return { outcome: "publish", reason: "The stored build can be published." };
}
