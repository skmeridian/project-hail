import { isDeepStrictEqual } from "node:util";

import type { Handler, JsonObject, Logger, NewJob } from "../../core/types.js";
import type { MemberState } from "../../reviewers/chain.js";
import type { AgentReviewRecord, FindingRef } from "../../reviewers/types.js";
import { buildNotice, retryAction } from "../notices.js";
import { fingerprintFinding } from "../protocol/findingIdentity.js";
import type { Notice } from "../types.js";

import { ROUND_STEPS, UNANSWERED_STEP } from "../limits/roundSteps.js";
import {
  fixerAtWork,
  internalReviewDone,
  isFromGate,
  isLateLook,
  takeAdvisoryFix,
} from "./advisoryFix.js";
import { externalAgentJob } from "./externalAgentRecord.js";
import { externalLimit } from "./externalLimit.js";
import { readActivity, readChain, spendOnce } from "./externalChain.js";
import type { ChainReading } from "./externalChain.js";
import { seated } from "./externalSeat.js";
import { leaveLine } from "./mergeTurn.js";
import { OWN_SOURCES } from "./reviewAtHead.js";
import { lookAtClearNow, publishReviewCheck, withdrawReviewCheck } from "./reviewCheck.js";
import { answerDetail, baseDetail, readReviewedBase } from "./reviewedBase.js";
import type { ReviewedBase } from "./reviewedBase.js";
import { baseChange, noteBase } from "./baseSeen.js";
import { firstStage, stepJob } from "./stages.js";
import { voidStops } from "./startOver.js";
import { TERMINAL_NOTICE_EFFECT, consentBlockers, ignore, isOutcome, stopJob } from "./common.js";
import { ConsentWithdrawnError, OffFoundError } from "./post.js";
import { isDone } from "./effect.js";
import { PARK_LOOK_MS } from "./gate.js";
import { consentStop, headSince, openStage } from "./stageKit.js";
import type { StageDeps, StageOutcome, StageTarget } from "./stageKit.js";

/** Wait reason of a thread parked on its external reviewers. */
export const EXTERNAL_PENDING = "external-pending";
/** The wait registered in place of an expiry that is already due, so that it cannot spin the queue. */
const MIN_WAIT_MS = 60_000;
/** Log event of a job this handler ended without acting. */
const EVENT = "external.skipped";

/** Longest stored text of an agent reviewer's finding. */
const MAX_STORED_BODY = 10_000;

/**
 * What the fixer is told about one external finding: where it is and its
 * host-computed identity. The reviewer's text is not stored; the fixer reads
 * it from the code host by id, quoted as data. Only an agent reviewer's text
 * (`keepBody`) is on no code host, so it is stored, cut to a limit; it is
 * untrusted like any other.
 *
 * Invariant: the fingerprint's source is `external`, so it never equals the
 * fingerprint of an internal finding, whatever path, line and title agree.
 */
function findingDetail(finding: FindingRef, keepBody: boolean): JsonObject {
  const title = finding.body.split(/\r?\n/u, 1)[0]?.slice(0, 200).trim() ?? "";
  const print = fingerprintFinding(
    {
      title: title === "" ? `${finding.source}:${finding.id}` : title,
      ...(finding.path === undefined ? {} : { file: finding.path }),
      ...(finding.line === undefined ? {} : { line: finding.line }),
    },
    "external",
  );
  return {
    source: finding.source,
    id: finding.id,
    ...(finding.path === undefined ? {} : { path: finding.path }),
    ...(finding.line === undefined ? {} : { line: finding.line }),
    fingerprint: { ...print },
    ...(keepBody ? { body: finding.body.slice(0, MAX_STORED_BODY) } : {}),
  };
}

/**
 * Appends each member's settled verdict for this head to the verdict log,
 * once, and spends the external round it ends.
 *
 * Invariants: the step ledger is the only count of rounds. Reviewers that
 * answer the same request end ONE round: the n-th verdict of any reviewer at
 * a head belongs to round n, which is spent once. It is spent before the
 * verdict is recorded, so a crash can count a round twice, never lose one.
 *
 * The base branch is written down as it is when the answer is recorded, not
 * when the reviewer read the change, which nobody tells the host. Unless
 * somebody rewrote the base, it has only gained commits since, so the
 * reviewer read at least what the pull request adds to it now.
 */
async function recordVerdicts(
  deps: StageDeps,
  target: StageTarget,
  threadKey: string,
  head: string,
  members: readonly MemberState[],
  log: Logger,
  agentReviews: readonly AgentReviewRecord[] = [],
): Promise<void> {
  // Read only when there is something new to record, and once for all of it.
  let reading: Promise<ReviewedBase> | undefined;
  const base = (): Promise<ReviewedBase> =>
    (reading ??= readReviewedBase(target, target.pull, null, log));
  const known = await deps.verdicts.atHead(threadKey, head);
  for (const { id, verdict } of members) {
    // Only a verdict that names this head is recorded for it.
    if ((verdict.kind !== "approved" && verdict.kind !== "changes") || verdict.at !== head)
      continue;
    const outcome = verdict.kind === "approved" ? "pass" : "changes";
    const newest = agentReviews.findLast((one) => one.reviewerId === id && one.head === head);
    const turn: JsonObject = newest?.turnOf === undefined ? {} : { turnOf: newest.turnOf };
    const detail: JsonObject =
      verdict.kind === "approved"
        ? { evidenceId: verdict.evidenceId, binding: verdict.binding, ...turn }
        : {
            ...turn,
            // Only an agent reviewer's verdict names its independence record.
            findings: verdict.findings.map((finding) =>
              findingDetail(finding, verdict.independence !== undefined),
            ),
          };
    // The same answer is recorded once; a second "changes" with other findings is a new row.
    // Compared by value: a stored record does not keep the order of its keys.
    const same: unknown = JSON.parse(JSON.stringify(detail));
    const repeat = known.some(
      (row) =>
        row.source === id &&
        row.verdict === outcome &&
        isDeepStrictEqual(answerDetail(row.detail), same),
    );
    if (repeat) continue;
    const earlier = (await deps.verdicts.history(threadKey, id)).filter(
      (row) => row.carriedFrom === undefined,
    );
    const round = earlier.filter((row) => row.headSha === head).length + 1;
    await spendOnce(deps, target, {
      threadKey,
      head,
      step: ROUND_STEPS.external,
      key: String(round),
    });
    // For the reader of the log only: this reviewer's own count. No limit reads it.
    const cycle = earlier.length + 1;
    await deps.verdicts.record({
      threadKey,
      headSha: head,
      source: id,
      verdict: outcome,
      cycle,
      detail: { ...detail, ...baseDetail(await base()) },
      // Known only for a local agent: Hail cannot see what a hosted reviewer runs.
      ...(verdict.independence === undefined
        ? {}
        : { runner: verdict.independence.reviewerRunner }),
    });
  }
}

/**
 * The handler of `run.external-review`: asks the configured reviewer chain
 * about the current head and routes on its answer. Pure IO shell; every
 * decision is `decideSummon`, `evaluateChain` or the loop governor.
 *
 * Invariants:
 * - Stage `off`: nobody is asked and nothing is read; the thread goes to the gate.
 * - Every verdict is for the head read in this job; it is appended to the
 *   verdict log before the thread is routed.
 * - The next step (fixer, gate, notice) is returned with the outcome and
 *   stored with the job's ending in one write.
 * - A chain that is still waiting leaves a wait WITH an expiry whose
 *   follow-up is this stage again; past the configured limit the stage stops
 *   with one notice instead of waiting on. While a local agent waits for the
 *   end of a pause, the limit of a required stage does not run.
 * - While a reviewer is awaited whose answer no event reports, the stage looks
 *   again every hour (`PARK_LOOK_MS`). It is this same job: it asks nobody who
 *   is not due anyway, and moves no limit.
 * - In shadow mode nobody was asked, so no request is late or refused: the
 *   stage says whom it would have asked, takes an answer to anybody's
 *   request, and goes on listening after the notice at the limit.
 * - Consent is read immediately before the first summon; without it nothing
 *   is asked and nothing is said.
 * - Nobody is asked before the loop governor agreed to one more `external`
 *   round, and a request that ended without a verdict spends the commit's
 *   allowance the governor reads.
 * - A review asked of a local agent is run by a job of its own
 *   (`run.external-agent`), queued with this job's ending.
 * - On another base branch than the one last seen at this head nothing is
 *   asked or recorded: the thread starts over, with the internal review first.
 * - `advisory`: verdicts are recorded and never block; the thread goes on to the gate. Where the
 *   repository has the findings fixed (`fixesAdvisory`), it goes to the fixer first, once for a commit.
 *   A look for a late answer (`lookForLateAnswer`) does nothing unless there are findings: it asks nobody
 *   and leaves every wait alone.
 */
export function externalReviewHandler(deps: StageDeps): Handler {
  return async (ctx): Promise<StageOutcome> => {
    const threadKey = ctx.job.threadKey;
    const target = await openStage(deps, ctx, EVENT);
    if (isOutcome(target)) return target;
    const { host, pr: ref, pull: pr, settings } = target;
    const head = pr.headSha;
    const mode = deps.stages(ref.repo).external;
    const toGate: NewJob[] = [stepJob("run.merge", threadKey, head)];
    const stop = (notice: Notice, summary: string): StageOutcome => ({
      kind: "done",
      reason: notice.reason,
      summary,
      followUps: [stopJob(notice)],
    });

    if (mode === "off") {
      const skipped = ignore(ctx, EVENT, "stage-off", "external review is switched off here");
      return { ...skipped, followUps: toGate };
    }
    const configured = deps.externalReview(ref.repo);
    if (configured === null || configured.chain.reviewers.some((id) => OWN_SOURCES.includes(id))) {
      return stop(
        buildNotice({
          kind: "config-invalid",
          threadKey,
          head,
          reason: "external-not-configured",
          what: "The external review did not run.",
          why: "External review is switched on for this repository, but no usable reviewer chain is configured.",
          actions: [
            "Ask the operator to configure the reviewer chain or to switch the stage off.",
            retryAction({ retryTag: settings.tags.retry }),
          ],
        }),
        "no usable reviewer chain is configured",
      );
    }

    const rebased = await noteBase(deps, target, threadKey, pr, async (askAgain) => {
      if (askAgain) await withdrawReviewCheck(deps, ctx, target, threadKey, head);
      await voidStops(deps, threadKey, head, askAgain);
    });
    if (rebased) {
      const first = stepJob(firstStage(deps.stages(ref.repo)), threadKey, head);
      return {
        kind: "superseded",
        reason: "base-changed",
        summary: "the pull request points at another base branch; the thread starts over",
        followUps: [first],
      };
    }
    const change = await baseChange(deps, target, threadKey, pr);
    const [activity, since] = await Promise.all([
      readActivity(deps, host, pr, threadKey),
      headSince(deps, target, threadKey, head),
      deps.threads.ensure(threadKey, ref.repo.slug, ref.number, ref.repo.id),
    ]);
    const govern = (step: "fix" | "external"): Promise<StageOutcome | null> =>
      externalLimit(deps, target, threadKey, step);

    const setup = await seated(deps, target, configured, { threadKey, head, claim: true });
    const at = { deps, target, setup, threadKey };
    const chain = { ...at, activity, headSince: since, baseChange: change };
    let reading: ChainReading = await readChain(chain);
    const record = (from: ChainReading): Promise<void> =>
      recordVerdicts(deps, target, threadKey, head, from.members, ctx.log, activity.agentReviews);
    const fixer = (count: number): StageOutcome => {
      const fix = stepJob("run.fixer", threadKey, head);
      return {
        kind: "done",
        reason: "external-changes",
        summary: `${String(count)} external finding(s)`,
        followUps: [
          { ...fix, payload: { ...fix.payload, source: "external" } },
          ...lookAtClearNow(settings, threadKey, head),
        ],
      };
    };
    if (isLateLook(ctx.job)) {
      // It asks nobody, and whatever carries the thread stays as it is. Only a look that the gate
      // asked for goes back there, unless a fixer is at work.
      const back = isFromGate(ctx.job) && !(await fixerAtWork(deps, ctx));
      const nothing: StageOutcome = {
        kind: "done",
        reason: "external-no-late-findings",
        summary: "no findings of an advisory reviewer go to the fixer now",
        followUps: back ? toGate : [],
      };
      const { verdict } = reading;
      if (mode !== "advisory" || verdict.kind !== "changes") return nothing;
      if (!(await internalReviewDone(deps, target, threadKey))) return nothing;
      const withheld = await consentStop(deps, ctx, EVENT, ref);
      if (withheld !== null) return withheld;
      await record(reading);
      const asked = { threadKey, headSha: head, step: "fix", planning: true } as const;
      if ((await deps.loopGovernor(asked)).action !== "continue") return nothing;
      if (!(await takeAdvisoryFix(deps, ctx, target, head))) return nothing;
      await deps.waits.clear(threadKey);
      return fixer(verdict.findings.length);
    }
    const asks = reading.due.length > 0;
    // Consent is the last read of the code host before the first write.
    const withheld = await consentStop(deps, ctx, EVENT, ref);
    if (withheld !== null) return withheld;
    for (const key of reading.unanswered) {
      await spendOnce(deps, target, { threadKey, head, step: UNANSWERED_STEP, key });
    }
    if (asks) {
      const limited = await govern("external");
      if (limited !== null) {
        await record(reading);
        return limited;
      }
      try {
        reading = await readChain({ ...chain, ctx });
      } catch (error) {
        if (error instanceof OffFoundError || !(error instanceof ConsentWithdrawnError)) {
          throw error;
        }
        // Withdrawn while the request to the reviewer waited for its turn: it was not sent.
        return {
          ...ignore(ctx, EVENT, "no-consent", error.message),
          blockers: consentBlockers(error.consent.reason),
        };
      }
    }
    await record(reading);
    const { verdict } = reading;
    // An answer ends the wait for one: left behind, it would only ask for this look again.
    if (verdict.kind !== "waiting") await deps.waits.clear(threadKey);
    ctx.log.event("external.verdict", {
      head,
      verdict: verdict.kind,
      summoned: [...reading.summoned],
      mode,
    });
    const { unrequested } = reading;
    if (unrequested.length > 0) {
      ctx.log.event("external.unrequested", { head, reviewers: unrequested });
    }
    // Who asked is on no record that Hail could read, so the text claims no more than that.
    const origin =
      unrequested.length > 0
        ? `; Hail did not ask ${unrequested.join(", ")} about commit ${head.slice(0, 12)} (shadow mode): somebody else did, or nobody`
        : "";
    const done = (summary: string, followUps: readonly NewJob[]): StageOutcome => ({
      kind: "done",
      reason: `external-${verdict.kind}`,
      summary: `${summary}${origin}`,
      followUps,
    });

    switch (verdict.kind) {
      case "approved":
        return done(`approved by ${verdict.by.join(", ")}`, toGate);
      case "changes": {
        const recorded = done("findings recorded (advisory)", toGate);
        if (mode === "advisory") {
          if (settings.fixesAdvisory !== true) return recorded;
        } else {
          // This may go to the fixer without the gate, and an earlier pass must not stand meanwhile.
          await publishReviewCheck(deps, ctx, target, { threadKey, head, state: "failure" });
        }
        const limited = await govern("fix");
        if (limited !== null) return limited;
        if (mode === "advisory" && !(await takeAdvisoryFix(deps, ctx, target, head))) {
          // The round is taken. While its fixer has not finished, the gate would stop at these very findings.
          return (await fixerAtWork(deps, ctx)) ? { ...recorded, followUps: [] } : recorded;
        }
        const { summary, ...sent } = fixer(verdict.findings.length);
        return { ...sent, summary: `${summary}${origin}` };
      }
      case "stalled":
        if (mode === "advisory") return done("the chain stalled (advisory)", toGate);
        return stop(
          buildNotice({
            kind: "external-review-stalled",
            threadKey,
            head,
            reason: "external-stalled",
            what: "The external review did not complete.",
            why: verdict.reason,
            actions: [
              "Ask the external reviewer yourself, or change the reviewer configuration.",
              `Comment \`${settings.tags.retry}\` to ask again at this commit, or push a new commit.`,
            ],
          }),
          "the reviewer chain stalled",
        );
      case "waiting": {
        const now = deps.clock.now().getTime();
        // An advisory stage never holds a pull request up for longer than its limit.
        const paused = mode === "advisory" ? 0 : (reading.pausedUntil?.getTime() ?? 0);
        const deadline = Math.max(since.getTime(), paused) + Math.max(0, setup.waitMs);
        const park = (until: number): Promise<void> =>
          deps.waits.wait(
            threadKey,
            head,
            EXTERNAL_PENDING,
            ["comment", "review", "checks", "command"],
            new Date(until > now ? until : now + MIN_WAIT_MS),
            {
              onExpiry: "resume",
              followUp: { kind: "run.external-review", payload: { headSha: head } },
            },
          );
        const { unasked, uncounted } = reading;
        // The host's reasons, never the reviewer's words.
        const why =
          uncounted.length > 0 ? ` An answer did not count (${uncounted.join("; ")}).` : "";
        if (uncounted.length > 0) ctx.log.event("external.uncounted", { head, answers: uncounted });
        const wouldAsk = `Hail runs in shadow mode and asked nobody. It would have asked ${unasked.join(", ")} about commit ${head.slice(0, 12)}`;
        if (unasked.length > 0) ctx.log.event("external.would-ask", { head, reviewers: unasked });
        if (now >= deadline) {
          if (mode === "advisory") return done("no answer in time (advisory)", toGate);
          if (unasked.length > 0) {
            // No request was sent, so nothing ends for good here: an answer to somebody else's
            // request is still taken, however late. The notice is recorded once.
            await park(now + setup.waitMs);
            const told = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: head, head };
            if (await isDone(deps, target, told)) return done(wouldAsk, []);
          }
          return stop(
            buildNotice({
              kind: "external-review-stalled",
              threadKey,
              head,
              reason: `${EXTERNAL_PENDING}-expired`,
              what: "The external review did not complete.",
              why:
                unasked.length > 0
                  ? `${wouldAsk}. No answer to somebody else's request that counts came within the configured limit.${why} A later answer for this commit still counts.`
                  : `No answer that counts came within the configured limit from: ${verdict.on.join(", ")}.${why}`,
              actions: [
                "Ask the external reviewer yourself, or check that it is installed and running.",
                `Comment \`${settings.tags.retry}\` to ask again at this commit, or push a new commit.`,
              ],
            }),
            "the external reviewers did not answer in time",
          );
        }
        const limit = Math.min(reading.nextSilenceAt?.getTime() ?? deadline, deadline);
        // The look is one more expiry of the same wait. Both limits count from times on record,
        // so however often the step looks, the wait ends when it would have ended without.
        const unreported = verdict.on.some((id) => setup.unreported?.includes(id) === true);
        await park(unreported ? Math.min(now + PARK_LOOK_MS, limit) : limit);
        const on = `waiting on ${verdict.on.join(", ")}`;
        // Derived from what is asked and unanswered, not from having asked now: a job lost to a crash is queued again.
        const runs = reading.toRun.map((run) => externalAgentJob(threadKey, head, run));
        // Past its time it holds nobody back in the merge line. The gate lets it join again at its answer.
        const next = reading.late ? await leaveLine(deps, threadKey) : [];
        return done(unasked.length > 0 ? `${on}. ${wouldAsk}` : on, [...runs, ...next]);
      }
    }
  };
}
