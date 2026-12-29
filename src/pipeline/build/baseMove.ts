/** Whether the files a plan names or quotes are the same on a base that moved. */
import type { Read } from "./facts.js";
import type { PlanFileFact } from "./validatePlan.js";

/**
 * The files that differ between the commit a plan was made for and the tip.
 * Pure. Unread when one of them could not be read on either side: such a file
 * is never taken as unchanged.
 */
export function changedPlanFiles(
  before: readonly PlanFileFact[],
  tip: readonly PlanFileFact[],
): Read<readonly string[]> {
  const now = new Map(tip.map((file) => [file.path, file]));
  if (now.size !== before.length) return { ok: false };
  const changed: string[] = [];
  for (const old of before) {
    const file = now.get(old.path);
    if (file === undefined || file.kind === "unreadable" || old.kind === "unreadable")
      return { ok: false };
    if ([old, file].some(({ kind, text }) => kind === "text" && text === undefined))
      return { ok: false };
    const same = file.kind === old.kind && file.text === old.text && file.confined === old.confined;
    if (!same) changed.push(old.path);
  }
  return { ok: true, value: changed };
}
