import { settingsAreDue } from "../../core/settingsWatch.js";
import type { SiteTreeRead } from "../../core/siteTree.js";
import type { Clock, Logger } from "../../core/types.js";
import type { FollowedSite } from "./siteConfig.js";

export interface SiteWatchDeps {
  /** What this process runs with. */
  readonly site: FollowedSite;
  readonly read: () => Promise<SiteTreeRead>;
  readonly clock: Pick<Clock, "now">;
  readonly log: Logger;
}

/**
 * Says when a running process should end, so that its service starts it again
 * with the settings that count now. Undefined where the file allows no changes.
 *
 * The answer never throws and stays true once it was true. A look that fails
 * changes nothing.
 */
export function siteWatch(deps: SiteWatchDeps): (() => Promise<boolean>) | undefined {
  const { site, read, clock, log } = deps;
  if (site.state === "off") return undefined;
  const endsAt = site.changesAt?.getTime() ?? null;
  let revision = site.revision;
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  let due = false;
  let failed = false;

  const look = async (): Promise<boolean> => {
    // Refused changes can become usable through the file as well, so only a full read tells.
    if (site.state === "refused") {
      const next = await site.again();
      revision = next.revision;
      return next.state !== "refused";
    }
    const now = clock.now().getTime();
    if (settingsAreDue({ firstAt, lastAt, endsAt }, now)) return true;
    const found = await read();
    if (found.state === "unreadable") throw new Error("the changes cannot be read");
    const latest = found.state === "tree" ? found.tree.revision : 0;
    if (latest !== revision) {
      revision = latest;
      firstAt ??= now;
      lastAt = now;
    }
    return settingsAreDue({ firstAt, lastAt, endsAt }, now);
  };

  return async () => {
    if (due) return true;
    try {
      due = await look();
      failed = false;
      if (due) log.event("config.site-changed", { revision });
    } catch (error) {
      if (!failed) {
        log.event("config.site-look.error", {
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      failed = true;
    }
    return due;
  };
}
