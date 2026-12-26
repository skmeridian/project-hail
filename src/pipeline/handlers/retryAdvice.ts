import type { JobKind, JsonObject, Logger } from "../../core/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { mentionsRetry, withoutRetry } from "../notices.js";
import type { Notice, NoticeKind } from "../types.js";

import type { Scope } from "./common.js";
import type { HandlerDeps, LoopStep } from "./deps.js";
import { firstShadowCommit } from "./shadowLoop.js";
import { firstStage, loopStepOf } from "./stages.js";

/** The round that a retry after a stop of this kind comes to, besides the first step of the loop. */
const NEXT_STEP: Readonly<Partial<Record<NoticeKind, LoopStep>>> = {
  "review-unusable": "review",
  "fix-failed": "fix",
  "fix-rejected": "fix",
  "conflict-unresolved": "update",
  "external-review-stalled": "external",
};

/** Most commits of shadow mode followed from one head. More than the most rounds there can be. */
const MAX_FOLLOWED = 50;

/** Where a fix that is tried again would start: in shadow mode at the last commit it kept, as the fix step itself does. */
async function fixStart(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  head: string,
): Promise<string> {
  let at = head;
  if (writeModeOf(scope.host, scope.repo) !== "shadow") return at;
  for (let followed = 0; followed < MAX_FOLLOWED; followed += 1) {
    const next = await firstShadowCommit(deps, scope, threadKey, at);
    if (next === null || next === at) break;
    at = next;
  }
  return at;
}

/** Why a notice does not recommend to try again, as its terminal row keeps it for `hail status`. */
export interface RuledOutRetry {
  /** The code of the limit that would stop the retry. */
  readonly retryLimit: string;
  /** Set when no `extend` lifts that limit. */
  readonly retryAtCeiling?: true;
}

/** A notice as it is posted, and what is stored with it where its retry was ruled out. */
export interface AdvisedNotice {
  readonly notice: Notice;
  readonly ruledOut: RuledOutRetry | null;
}

function failedStep(payload: JsonObject): LoopStep | null {
  const kind = payload["failedKind"];
  return typeof kind === "string" ? loopStepOf(kind as JobKind) : null;
}

/**
 * The notice without a recommendation to try again at a commit where a limit
 * would stop the retry at once. The governor is asked what the command and
 * the step behind it will ask, and what it says lifts the limit takes the
 * place of the advice. The limit is handed back as well, to be stored with
 * the notice: it is a fact of that moment, and a later `extend` makes it void.
 *
 * Invariants:
 * - It only reads: no extension is spent on the question.
 * - It never keeps a notice from being posted. Where the governor cannot
 *   answer, the advice stays as it was, and the log says so.
 */
export async function withPossibleRetry(
  { deps, scope, log }: { deps: HandlerDeps; scope: Scope; log: Pick<Logger, "event"> },
  notice: Notice,
  payload: JsonObject,
): Promise<AdvisedNotice> {
  const { retry } = scope.settings.tags;
  const asItWas = { notice, ruledOut: null };
  if (!mentionsRetry(notice.actions, retry)) return asItWas;
  const { threadKey, head, kind } = notice;
  const first = loopStepOf(firstStage(deps.stages(scope.repo)));
  const next = NEXT_STEP[kind] ?? failedStep(payload);
  const steps = new Set([first, next].filter((step) => step !== null));
  try {
    for (const step of steps) {
      const start = step === "fix" ? await fixStart(deps, scope, threadKey, head) : head;
      const verdict = await deps.loopGovernor({
        ...{ threadKey, headSha: head, step, planning: true, onlyAsking: true },
        ...(start === head ? {} : { unpushedSha: start }),
      });
      if (verdict.action === "continue") continue;
      log.event("notice.retry-ruled-out", { head, step, reason: verdict.reason });
      const instead = `Trying again at this commit would stop at a limit. ${verdict.detail}`;
      return {
        notice: { ...notice, actions: withoutRetry(notice.actions, retry, instead) },
        ruledOut: {
          retryLimit: verdict.reason,
          ...(verdict.atCeiling === true ? { retryAtCeiling: true } : {}),
        },
      };
    }
  } catch (error) {
    log.event("notice.limits-unread", {
      ...{ head, error: error instanceof Error ? error.name : "unknown" },
    });
  }
  return asItWas;
}
