import { HostError } from "./types.js";
import type { Sha } from "./types.js";

/**
 * For a code host whose deletion of a branch cannot name a commit: reads the
 * tip, to be called directly before the request. A push in the moment between
 * the two is still lost, so an adapter that can name the commit does that.
 *
 * @returns false when the branch is gone already.
 * @throws `HostError("head_moved")` when the branch points at another commit.
 */
export async function stillAt(read: () => Promise<Sha | null>, expected: Sha): Promise<boolean> {
  const tip = await read();
  if (tip === null) return false;
  if (tip.toLowerCase() !== expected.toLowerCase()) throw branchMoved();
  return true;
}

/** The error of a deletion that was not made because the branch points at another commit. */
export function branchMoved(options?: ErrorOptions): HostError {
  return new HostError("head_moved", "the branch moved before its deletion", undefined, options);
}
