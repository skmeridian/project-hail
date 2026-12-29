import type { Read } from "./facts.js";

/** Whether the repository can take one more build. */
export interface StartFacts {
  /** `build.max_open_prs`. */
  readonly maxOpenPrs: number;
  /**
   * The deduplicated count of Hail's open pull requests plus our rows, keyed
   * by pull request number. Excludes the build being judged. Rows waiting
   * for a place are included only when selecting a new build.
   */
  readonly openCount: Read<number>;
  /** Whether a build is already running for this repository. */
  readonly building: Read<boolean>;
}

/** Whether one more build may start. */
export interface StartRuling {
  readonly start: boolean;
  /** Plain words. */
  readonly reason: string;
}

const no = (reason: string): StartRuling => ({ start: false, reason });

/**
 * One build at a time, and at most `maxOpenPrs` open, counting builds in
 * flight. An unreadable count starts nothing. Nothing calls this yet.
 */
export function mayStartNext(facts: StartFacts): StartRuling {
  if (!Number.isSafeInteger(facts.maxOpenPrs) || facts.maxOpenPrs < 1) {
    return no("The limit on open pull requests is not usable.");
  }
  if (
    !facts.openCount.ok ||
    !Number.isSafeInteger(facts.openCount.value) ||
    facts.openCount.value < 0
  ) {
    return no("The number of open pull requests could not be read.");
  }
  if (!facts.building.ok) return no("Whether a build is running could not be read.");
  if (facts.building.value) return no("A build is already running for this repository.");
  if (facts.openCount.value >= facts.maxOpenPrs) {
    return no(
      `There are already ${String(facts.openCount.value)} open pull requests, and the limit is ${String(facts.maxOpenPrs)}.`,
    );
  }
  return { start: true, reason: "A build may start." };
}
