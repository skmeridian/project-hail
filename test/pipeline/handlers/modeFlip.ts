import assert from "node:assert/strict";

import type { WriteMode } from "../../../src/forge/writeGuard.js";

/**
 * Makes `target.mode` answer `from` for its first `reads` reads and `to` from
 * then on. Setting the mode ends that. A change between two reads cannot be
 * told from one at the next read, so trying every number of reads tries every
 * moment at which a change can matter.
 */
export function turnAfter(
  target: { mode: WriteMode },
  from: WriteMode,
  to: WriteMode,
  reads: number,
): { readonly turned: () => boolean } {
  let left = reads;
  let turned = false;
  Object.defineProperty(target, "mode", {
    configurable: true,
    enumerable: true,
    get: () => {
      if (left > 0) {
        left -= 1;
        return from;
      }
      turned = true;
      return to;
    },
    set: (value: WriteMode) => {
      Object.defineProperty(target, "mode", { value, writable: true, configurable: true });
    },
  });
  return { turned: () => turned };
}

/**
 * Plays a scenario once for every moment at which the mode can change, and
 * stops after the first play that ended without meeting the change.
 *
 * @param play Runs a fresh scenario whose mode turns after `reads` reads; returns whether it turned.
 * @returns how many plays met the change.
 */
export async function everyMoment(play: (reads: number) => Promise<boolean>): Promise<number> {
  for (let reads = 1; reads < 500; reads += 1) {
    if (!(await play(reads))) return reads - 1;
  }
  return assert.fail("the scenario asks for the mode without end");
}

/** The directions in which a repository can be switched while a job runs. */
export const TURNS = [
  ["shadow", "live"],
  ["live", "shadow"],
  ["live", "off"],
  ["shadow", "off"],
] as const;
