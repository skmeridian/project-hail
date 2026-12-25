/**
 * The variable that carries a run's ledger marker into the child and, by
 * inheritance, into everything the child starts. If the host dies between
 * the spawn and attaching the pid, the marker is how the child is found.
 */
export const RUN_MARKER_ENV = "HAIL_RUN_MARKER";

/**
 * True for a well-formed run marker: letters, digits and hyphens only. A
 * marker is compared against process environments and command lines, so
 * anything else is refused rather than searched for.
 */
export function isRunMarker(text: string): boolean {
  return /^[A-Za-z0-9-]{8,64}$/u.test(text);
}
