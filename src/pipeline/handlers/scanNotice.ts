import type { NewJob } from "../../core/types.js";
import type { ScanInput } from "../gate/index.js";
import { UNFINISHED_SCAN } from "../gate/predicates.js";
import { noticeKey } from "../notices.js";
import type { NoticeKind } from "../types.js";

import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT, noticeJob } from "./common.js";
import type { Scope } from "./common.js";
import { isDone, standingRow } from "./effect.js";
import type { GateDeps } from "./gateFacts.js";
import type { ScanFacts } from "./scan.js";

/** Reason of the message that the scans finished after all. */
export const SCANS_FINISHED = "scans-finished";
/** Ends the reason of a scan stop that comes back after that message. */
const AGAIN = "-again";

/** What people were told about the scans of one head. */
export interface ScanStory {
  /** Whether a notice that the scans did not finish is the last word. */
  readonly stopped: boolean;
  /** Whether people were told that they finished after all. */
  readonly finished: boolean;
}

/** Reads what the notices at this head said about the scans. A shadow notice does not count once live. */
export async function scanStory(
  deps: GateDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  head: string,
): Promise<ScanStory> {
  const told = async (kind: NoticeKind, reasons: readonly string[]): Promise<boolean> => {
    for (const reason of reasons) {
      const key = noticeKey({ kind, reason, head });
      if (await isDone(deps, scope, { threadKey, kind: NOTICE_EFFECT, key })) return true;
    }
    return false;
  };
  const again = UNFINISHED_SCAN.map((reason) => `${reason}${AGAIN}`);
  const finished = await told("resumed", [SCANS_FINISHED]);
  return { finished, stopped: await told("gate-blocked", finished ? again : UNFINISHED_SCAN) };
}

/** The reason to announce a scan stop under: another one after people heard that the scans had finished. Pure. */
export function scanStopReason(reason: string, story: ScanStory): string {
  return story.finished ? `${reason}${AGAIN}` : reason;
}

/**
 * The message that takes back an earlier notice: the scans of this head did
 * finish, and found nothing that blocks. Empty when there is nothing to take back.
 *
 * Invariants:
 * - Only for scans that are clean or switched off. A scan that found
 *   something has its own notice, which says more.
 * - At most once per head. A scan stop after it is announced once more, so
 *   the last word is not that all is well; then it stays at that.
 * - The mark that a person has the next move goes with the notice, unless it
 *   stands for another stop.
 */
export async function scansFinished(
  deps: GateDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  head: string,
  scans: Pick<ScanFacts, "secrets" | "vulnerabilities">,
): Promise<NewJob[]> {
  const fine = ({ outcome }: ScanInput): boolean =>
    outcome === "clean" || outcome === "not-scanned";
  if (!fine(scans.secrets) || !fine(scans.vulnerabilities)) return [];
  const story = await scanStory(deps, scope, threadKey, head);
  if (story.finished || !story.stopped) return [];
  const key = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: head, head };
  const reason = (await standingRow(deps, scope, key))?.detail?.["reason"];
  if (UNFINISHED_SCAN.some((unfinished) => unfinished === reason)) {
    await deps.effects.clearHead(threadKey, TERMINAL_NOTICE_EFFECT, head);
  }
  const detail =
    "The security scans of this commit have finished and found nothing that blocks. The earlier notice that they did not finish no longer applies.";
  return [noticeJob(threadKey, { kind: "resumed", reason: SCANS_FINISHED, head, detail })];
}
