import type { NewJob } from "../../core/types.js";
import type { GateDecision } from "../gate/evaluate.js";
import type { ScanInput } from "../gate/index.js";
import { unfinishedScans } from "../gate/predicates.js";
import { buildNotice, noticeKey } from "../notices.js";
import type { NoticeKind } from "../types.js";

import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT, stopJob } from "./common.js";
import type { Scope } from "./common.js";
import { isDone, standingRow } from "./effect.js";
import type { GateDeps } from "./gateFacts.js";
import type { ScanReading } from "./scan.js";

/** Reason of the message that the scans finished after all. */
export const SCANS_FINISHED = "scans-finished";
/** Ends the reason of a scan stop that comes back after that message. */
const AGAIN = "-again";

/** What people were told about the scans of one head. */
interface ScanStory {
  /** Whether a notice that the scans did not finish is the last word. */
  readonly stopped: boolean;
  /** Whether people were told that they finished after all. */
  readonly finished: boolean;
}

type Where = Pick<Scope, "host" | "repo">;

/** Reads what the notices at this head said about the scans. A shadow notice does not count once live. */
async function scanStory(
  deps: GateDeps,
  scope: Where,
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
  const reasons = unfinishedScans();
  const finished = await told("resumed", [SCANS_FINISHED]);
  const stops = finished ? reasons.map((reason) => `${reason}${AGAIN}`) : reasons;
  return { finished, stopped: await told("gate-blocked", stops) };
}

/**
 * The decision under the reason people know it by. A stop because a scan did
 * not finish has a reason of its own once they heard that the scans had
 * finished, so it is told although the first one was. `told` says that they
 * know this stop already. Every other decision comes back as it is.
 */
export async function scanStop(
  deps: GateDeps,
  scope: Where,
  threadKey: string,
  head: string,
  decision: GateDecision,
): Promise<{ readonly decision: GateDecision; readonly told: boolean }> {
  if (decision.kind !== "refuse" || !unfinishedScans().includes(decision.blocker.reason)) {
    return { decision, told: false };
  }
  const { finished, stopped } = await scanStory(deps, scope, threadKey, head);
  if (!finished) return { decision, told: stopped };
  const blocker = { ...decision.blocker, reason: `${decision.blocker.reason}${AGAIN}` };
  const blockers = [blocker, ...decision.blockers.slice(1)];
  return { decision: { ...decision, blocker, blockers }, told: stopped };
}

/**
 * The message that takes back an earlier notice: the scans of this head did
 * finish, and found nothing that blocks. Empty when there is nothing to take back.
 *
 * Invariants:
 * - Only when the searches for secrets and vulnerabilities are clean or
 *   switched off. One that found something has its own notice, which says
 *   more. The scans of the CI scripts and of the merges of the base only have
 *   to have an answer: what it means is told by the rules that ask for them.
 * - At most once per head. A scan stop after it is announced once more, so
 *   the last word is not that all is well; then it stays at that.
 * - The mark that a person has the next move goes with the notice, unless it
 *   stands for another stop.
 */
export async function scansFinished(
  deps: GateDeps,
  scope: Where,
  threadKey: string,
  head: string,
  scans: ScanReading,
): Promise<NewJob[]> {
  const fine = ({ outcome }: ScanInput): boolean =>
    outcome === "clean" || outcome === "not-scanned";
  if (!fine(scans.secrets) || !fine(scans.vulnerabilities)) return [];
  const answered = (scan: ScanInput | undefined): boolean =>
    scan === undefined || fine(scan) || scan.outcome === "blocked";
  if (!answered(scans.scripts) || !answered(scans["base-changes"])) return [];
  const story = await scanStory(deps, scope, threadKey, head);
  if (story.finished || !story.stopped) return [];
  const key = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: head, head };
  const reason = (await standingRow(deps, scope, key))?.detail?.["reason"];
  if (unfinishedScans().some((unfinished) => unfinished === reason)) {
    await deps.effects.clearHead(threadKey, TERMINAL_NOTICE_EFFECT, head);
  }
  const what = "The stop because of the security scans is over.";
  const why =
    "The security scans of this commit have finished and found no secret and no vulnerability that blocks. The earlier notice that they did not finish no longer applies.";
  const about = { kind: "resumed", reason: SCANS_FINISHED, threadKey, head } as const;
  return [stopJob(buildNotice({ ...about, what, why, actions: [] }))];
}
