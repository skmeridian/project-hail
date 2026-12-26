import type { HailConfig } from "../../config/types.js";
import { parseDuration } from "../../util/duration.js";

/** `notices.stop_reminder` in milliseconds, or null when it is `0`: never. Pure. */
export function stopReminderMs({ notices }: Pick<HailConfig, "notices">): number | null {
  const { stop_reminder: after } = notices;
  return after === 0 || after === "0" ? null : parseDuration(after);
}
