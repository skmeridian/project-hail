import { BUILD_LOOK_INTAKE, issueLookEvent } from "../../forge/issueLook.js";
import type { IssueLookInput } from "../../forge/issueLook.js";
import type { NormalisedEvent } from "../../forge/types.js";

/**
 * The poll-side twin of an issue webhook. Same dedupe key, so a label seen
 * both ways is one job. `pollRepo` does not call this: intake is off and
 * nothing lists issues yet. Pass `intake: true` only after that gate is on.
 */
export function labelledIssueEvent(
  input: Omit<IssueLookInput, "intake"> & { readonly intake?: boolean },
): NormalisedEvent | null {
  const { intake = BUILD_LOOK_INTAKE, ...rest } = input;
  return issueLookEvent({ ...rest, intake });
}
