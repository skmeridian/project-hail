import { isDeepStrictEqual } from "node:util";

import type { Handler, JsonObject, NewJob } from "../../core/types.js";
import type { MemberState } from "../../reviewers/chain.js";
import type { AgentReviewRecord, FindingRef } from "../../reviewers/types.js";
import { limitNoticeKind } from "../limits/verdict.js";
import { buildNotice, roundBrakeNotice } from "../notices.js";
import { fingerprintFinding } from "../protocol/findingIdentity.js";
import type { Notice } from "../types.js";

import { ROUND_STEPS } from "../limits/roundSteps.js";
import { externalAgentJob } from "./externalAgentRecord.js";
import { UNANSWERED_STEP, readActivity, readChain, spendOnce } from "./externalChain.js";
import type { ChainReading } from "./externalChain.js";
import { seated } from "./externalSeat.js";
import { DECLINE_SOURCE, INTERNAL_SOURCE } from "./reviewAtHead.js";
import { stepJob } from "./stages.js";
import { ignore, isOutcome } from "./common.js";
import { consentStop, headSince, openStage, stopJob } from "./stageKit.js";
import type { StageDeps, StageOutcome, StageTarget } from "./stageKit.js";

/** Wait reason of a thread parked on its external reviewers. */
export const EXTERNAL_PENDING = "external-pending";
/** The shortest wait registered, so an expiry that is already due cannot spin the queue. */
const MIN_WAIT_MS = 60_000;
/** Log event of a job this handler ended without acting. */
const EVENT = "external.skipped";

/** Verdict sources Hail itself writes. A reviewer under one of these names would speak for the internal review. */
const RESERVED_SOURCES: readonly string[] = [INTERNAL_SOURCE, DECLINE_SOURCE];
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
 */
async function recordVerdicts(
  deps: StageDeps,
  target: StageTarget,
  threadKey: string,
  head: string,
  members: readonly MemberState[],
  agentReviews: readonly AgentReviewRecord[] = [],
): Promise<void> {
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
        row.source === id && row.verdict === outcome && isDeepStrictEqual({ ...row.detail }, same),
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
      detail,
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
 *   with one notice instead of waiting on.
 * - Consent is read immediately before the first summon; without it nothing
 *   is asked and nothing is said.
 * - Nobody is asked before the loop governor agreed to one more `external`
 *   round, and a request that ended without a verdict spends the commit's
 *   allowance the governor reads.
 * - A review asked of a local agent is run by a job of its own
 *   (`run.external-agent`), queued with this job's ending.
 * - `advisory`: verdicts are recorded and never block; the thread goes on to the gate.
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
    const context = { threadKey, head, retryTag: settings.tags.retry };

    if (mode === "off") {
      const skipped = ignore(ctx, EVENT, "stage-off", "external review is switched off here");
      return { ...skipped, followUps: toGate };
    }
    const configured = deps.externalReview(ref.repo);
    if (
      configured === null ||
      configured.chain.reviewers.some((id) => RESERVED_SOURCES.includes(id))
    ) {
      return stop(
        buildNotice({
          kind: "config-invalid",
          threadKey,
          head,
          reason: "external-not-configured",
          what: "The external review did not run.",
          why: "External review is switched on for this repository, but no usable reviewer chain is configured.",
          actions: ["Ask the operator to configure the reviewer chain or to switch the stage off."],
        }),
        "no usable reviewer chain is configured",
      );
    }

    const [activity, since] = await Promise.all([
      readActivity(deps, host, pr, threadKey),
      headSince(deps, target, threadKey, head),
      deps.threads.ensure(threadKey, ref.repo.slug, ref.number, ref.repo.id),
    ]);
    /** Asks the governor for one more `step`: null, or the outcome that ends this job instead. */
    const govern = async (step: "fix" | "external"): Promise<StageOutcome | null> => {
      const loop = await deps.loopGovernor({ threadKey, headSha: head, step });
      if (loop.action === "continue") return null;
      if (mode === "advisory") {
        const summary = `not asked again (${loop.reason}, advisory)`;
        return { kind: "done", reason: "external-limited", summary, followUps: toGate };
      }
      if (loop.action === "park" && loop.until > deps.clock.now()) {
        await deps.waits.wait(threadKey, head, loop.reason, ["command", "push"], loop.until, {
          onExpiry: "resume",
          followUp: { kind: "run.external-review", payload: { headSha: head } },
        });
        const summary = `parked by the loop governor (${loop.reason})`;
        return { kind: "done", reason: "external-parked", summary, followUps: [] };
      }
      return stop(
        roundBrakeNotice(context, loop.reason, loop.detail, limitNoticeKind(loop.action)),
        "the loop limit was reached",
      );
    };

    const setup = await seated(deps, target, configured, { threadKey, head, claim: true });
    const chain = { deps, target, setup, threadKey, activity, headSince: since };
    let reading: ChainReading = await readChain(chain);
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
        await recordVerdicts(deps, target, threadKey, head, reading.members, activity.agentReviews);
        return limited;
      }
      reading = await readChain({ ...chain, ctx });
    }
    await recordVerdicts(deps, target, threadKey, head, reading.members, activity.agentReviews);
    const { verdict } = reading;
    ctx.log.event("external.verdict", {
      head,
      verdict: verdict.kind,
      summoned: [...reading.summoned],
      mode,
    });
    const done = (summary: string, followUps: readonly NewJob[]): StageOutcome => ({
      kind: "done",
      reason: `external-${verdict.kind}`,
      summary,
      followUps,
    });

    switch (verdict.kind) {
      case "approved":
        return done(`approved by ${verdict.by.join(", ")}`, toGate);
      case "changes": {
        if (mode === "advisory") return done("findings recorded (advisory)", toGate);
        const limited = await govern("fix");
        if (limited !== null) return limited;
        const fix = stepJob("run.fixer", threadKey, head);
        return done(`${String(verdict.findings.length)} external finding(s)`, [
          { ...fix, payload: { ...fix.payload, source: "external" } },
        ]);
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
        const deadline = since.getTime() + Math.max(0, setup.waitMs);
        if (now >= deadline) {
          if (mode === "advisory") return done("no answer in time (advisory)", toGate);
          return stop(
            buildNotice({
              kind: "external-review-stalled",
              threadKey,
              head,
              reason: `${EXTERNAL_PENDING}-expired`,
              what: "The external review did not complete.",
              why: `No answer came within the configured limit from: ${verdict.on.join(", ")}.`,
              actions: [
                "Ask the external reviewer yourself, or check that it is installed and running.",
                `Comment \`${settings.tags.retry}\` to ask again at this commit, or push a new commit.`,
              ],
            }),
            "the external reviewers did not answer in time",
          );
        }
        const silence = reading.nextSilenceAt?.getTime() ?? deadline;
        const expiresAt = new Date(Math.max(now + MIN_WAIT_MS, Math.min(silence, deadline)));
        await deps.waits.wait(
          threadKey,
          head,
          EXTERNAL_PENDING,
          ["comment", "review", "checks", "command"],
          expiresAt,
          {
            onExpiry: "resume",
            followUp: { kind: "run.external-review", payload: { headSha: head } },
          },
        );
        // Derived from what is asked and unanswered, not from having asked now: a job lost to a crash is queued again.
        const runs = reading.toRun.map((run) => externalAgentJob(threadKey, head, run));
        return done(`waiting on ${verdict.on.join(", ")}`, runs);
      }
    }
  };
}
