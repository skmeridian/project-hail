import { HostError } from "./types.js";

/**
 * The outcome of a merge that the code host accepted and nobody has confirmed:
 * `transient`, so it counts as unknown and is settled by reading, never by
 * sending the merge again.
 */
export function unconfirmed(cause: unknown): HostError {
  return new HostError("transient", "the merge was accepted and is not confirmed", undefined, {
    cause,
  });
}

/**
 * Reads what became of a merge after the code host accepted it.
 *
 * Invariant: an error of `read` (no permission, not found, a rate limit, a
 * body nobody understands) says nothing about the merge and is never passed on
 * as its answer. Judge what was read outside of it: a pull request that reads
 * as closed or as merged elsewhere is an answer.
 */
export async function readAccepted<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw unconfirmed(error);
  }
}
