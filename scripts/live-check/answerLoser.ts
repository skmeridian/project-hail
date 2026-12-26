/** Loses the answer of a merge on purpose, after the code host has carried it out. */
import type { FetchFn } from "../../src/forge/transport.js";

/** What the reads do that follow a lost answer. */
export type ReadsAfter = "work" | "fail";

export interface AnswerLoser {
  readonly fetch: FetchFn;
  /**
   * From now on the answer of a merge is lost, and with `fail` everything
   * after it too, until {@link end}.
   */
  start(reads: ReadsAfter): void;
  /** Lets everything through again. @returns how often a merge was sent meanwhile. */
  end(): number;
}

const MERGE = /\/pulls\/\d+\/merge$/u;

/**
 * Wraps a `fetch`. Only an answer that says "merged" is lost: a refusal comes
 * through, since after it there is nothing to be unsure about.
 *
 * Invariant: while an answer is lost no second merge goes out. It is counted
 * and fails, so a caller that sends again is seen and does no harm.
 */
export function createAnswerLoser(fetch: FetchFn): AnswerLoser {
  let reads: ReadsAfter | null = null;
  let lost = false;
  let merges = 0;
  // What `fetch` itself throws when a connection breaks.
  const broken = (): TypeError => new TypeError("fetch failed");
  return {
    start(after) {
      reads = after;
      lost = false;
      merges = 0;
    },
    end() {
      reads = null;
      return merges;
    },
    fetch: async (url, init) => {
      if (reads === null) return fetch(url, init);
      const isMerge = init.method === "PUT" && MERGE.test(new URL(url).pathname);
      if (isMerge) merges += 1;
      if (lost && (isMerge || reads === "fail")) throw broken();
      const answer = await fetch(url, init);
      if (!isMerge || answer.status !== 200) return answer;
      lost = true;
      throw broken();
    },
  };
}
