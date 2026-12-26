/**
 * The vulnerability check of a commit of shadow mode. The audit commands need
 * only files, so Hail can run them on its own host, although the code host
 * never saw the commit.
 */
import type { HandlerContext, JsonObject, NewJob } from "../../core/types.js";
import type { PullRequest, RepoRef } from "../../forge/types.js";
import type { ScanInput } from "../gate/inputs.js";
import { ignore } from "./common.js";
import type { Scope } from "./common.js";
import { recordFact, SHADOW_FLAG, standingRow } from "./effect.js";
import type { GateDeps } from "./gateFacts.js";
import { unpushedCommitOf } from "./reviewSubject.js";
import { failedTries, liveScan, RETRY_AFTER_MS, SCAN_ENDED_EFFECT, tryKey } from "./scan.js";
import { COMMIT_GONE, shadowStop, unpushedJob } from "./shadowLoop.js";
import type { StageOutcome, StageTarget } from "./stageKit.js";

/**
 * The effect row with the result of a check at a commit of shadow mode, keyed
 * by that commit: `{ outcome, config, at }`. It has no place in `scan_result`,
 * which keeps one row per pull request: that of the pushed head.
 */
export const SHADOW_VULNS_EFFECT = "shadow-vulns";

/** A result that a gate may use: a check that ended, or one the configuration does without. */
type Settled = Extract<ScanInput["outcome"], "clean" | "blocked" | "not-scanned">;
const SETTLED: readonly unknown[] = ["clean", "blocked", "not-scanned"] satisfies Settled[];
const isSettled = (outcome: unknown): outcome is Settled => SETTLED.includes(outcome);

/** Checks a stored fix for known vulnerabilities, as a head on the code host is checked. */
export interface UnpushedVulnSource {
  /** What a result depends on besides the commit, and how long it holds. Null: nothing is configured. */
  settingsOf(repo: RepoRef): { readonly config: string; readonly maxAgeMs: number } | null;
  /**
   * True only when it is certain that the audit commands would be given the
   * same files at `commit` as at `remoteSha`. A doubt is false.
   */
  sameInput(threadKey: string, commit: string, remoteSha: string): Promise<boolean>;
  /**
   * Checks `commit` and stores nothing. `gone`: the stored commit is missing
   * or damaged. `moved`: the pull request has another head now. Rejects on a
   * worker without a workspace.
   */
  run(
    pull: PullRequest,
    commit: string,
    job: { readonly threadKey: string; readonly jobId: string; readonly signal: AbortSignal },
  ): Promise<Settled | "unreadable" | "gone" | "moved">;
}

/** What the gate knows about the check at a stored fix. */
export type UnpushedVulns =
  /** `scanned` is the commit the audit commands really saw. */
  | { readonly kind: "known"; readonly outcome: Settled; readonly scanned: string }
  /** It was tried and did not complete. */
  | { readonly kind: "failed" }
  /** Nobody can run it here. */
  | { readonly kind: "unavailable" }
  /** A job makes the result. `ask` is that job, or null when it is on its way. */
  | { readonly kind: "pending"; readonly ask: NewJob | null };

/** The commit a gate or scan job is about, and the pushed head it was built on. */
interface At {
  readonly scope: Scope;
  readonly threadKey: string;
  readonly pull: PullRequest;
  readonly commit: string;
}

/** Bound to the pushed head, so that a trusted retry (`clearHead`) checks again. */
const endedKey = ({ threadKey, pull, commit }: At) => ({
  ...{ threadKey, kind: SCAN_ENDED_EFFECT, key: `unpushed:${commit}`, head: pull.headSha },
});

const tried = (deps: GateDeps, { scope, threadKey, pull, commit }: At): Promise<number> =>
  failedTries(deps, scope, threadKey, pull.headSha, `unpushed:${commit}`);

/** The stored result at the commit, when it was made with these settings and is not too old. */
async function ownResult(
  deps: GateDeps,
  { scope, threadKey, commit }: At,
  settings: { readonly config: string; readonly maxAgeMs: number },
): Promise<Settled | null> {
  const key = { threadKey, kind: SHADOW_VULNS_EFFECT, key: commit, head: commit };
  const detail = (await standingRow(deps, scope, key))?.detail;
  const { outcome, config, at } = detail ?? {};
  if (!isSettled(outcome) || config !== settings.config || typeof at !== "string") return null;
  return deps.clock.now().getTime() - Date.parse(at) < settings.maxAgeMs ? outcome : null;
}

/**
 * What is known about the check at a stored fix. `pushed` is the outcome the
 * gate read for the pushed head just now.
 *
 * Invariants:
 * - The result of the pushed head holds for the fix, with or without
 *   findings, only when the audit commands would see the same files. It keeps
 *   its age: `pushed` was read under the same limit as in a live run.
 * - A check without a result is never clean, and at most one job per commit
 *   makes it.
 */
export async function unpushedVulns(
  deps: GateDeps,
  at: At,
  pushed: ScanInput["outcome"],
): Promise<UnpushedVulns> {
  const { scope, threadKey, pull, commit } = at;
  const source = deps.facts.unpushedVulns;
  const settings = source?.settingsOf(scope.repo) ?? null;
  if (source === undefined || settings === null) {
    return pushed === "not-scanned"
      ? { kind: "known", outcome: pushed, scanned: pull.headSha }
      : { kind: "unavailable" };
  }
  if (isSettled(pushed) && (await source.sameInput(threadKey, commit, pull.headSha))) {
    return { kind: "known", outcome: pushed, scanned: pull.headSha };
  }
  const own = await ownResult(deps, at, settings);
  if (own !== null) return { kind: "known", outcome: own, scanned: commit };
  if ((await standingRow(deps, scope, endedKey(at))) !== null) return { kind: "failed" };
  const live = await liveScan(deps, threadKey, pull.headSha, commit);
  const ask = unpushedJob("run.scan", threadKey, pull.headSha, commit);
  return { kind: "pending", ask: live === undefined ? ask : null };
}

/**
 * Records that the scan job of a stored fix failed for good, when `payload`
 * is that of `failedScanWake`. Without this the gate would ask for it again.
 */
export async function recordFailedUnpushedScan(
  deps: GateDeps,
  at: At,
  payload: JsonObject,
): Promise<void> {
  if (payload["scanFailed"] !== true) return;
  if ((await liveScan(deps, at.threadKey, at.pull.headSha, at.commit)) !== undefined) return;
  await recordFact(deps, at.scope, endedKey(at), {});
}

/**
 * The part of `run.scan` for a commit of shadow mode: the vulnerability check
 * alone, because the secret scan ran before the fix was stored.
 *
 * Invariants:
 * - The commit counts only while the repository is in shadow mode and the
 *   pull request's head is the one it was built on.
 * - A check that does not complete is tried again as often and as late as at
 *   a pushed head. After the last try that is recorded.
 * - It wakes the gate for this commit, never the one of the pushed head, and
 *   nothing is sent to the code host.
 */
export async function scanUnpushed(
  deps: GateDeps,
  ctx: HandlerContext,
  scope: StageTarget,
): Promise<StageOutcome> {
  const { threadKey } = ctx.job;
  const { pull } = scope;
  const scene = { ctx, scope, threadKey, settings: { stages: deps.stages(scope.repo) } };
  const commit = unpushedCommitOf(scene, pull);
  if (commit !== null && typeof commit !== "string") return commit;
  if (commit === null || commit === "") return shadowStop(scene, pull, COMMIT_GONE);
  const at: At = { scope, threadKey, pull, commit };
  const wake = unpushedJob("run.merge", threadKey, pull.headSha, commit);
  const source = deps.facts.unpushedVulns;
  const settings = source?.settingsOf(scope.repo) ?? null;
  if (source === undefined || settings === null || (await ownResult(deps, at, settings)) !== null) {
    return {
      ...{ kind: "done", reason: "nothing-to-scan", summary: "no scan is needed" },
      followUps: [wake],
    };
  }
  const startedAt = deps.clock.now();
  const job = { threadKey, jobId: ctx.job.id, signal: ctx.signal };
  const outcome = await source.run(pull, commit, job);
  if (outcome === "moved") {
    return ignore(ctx, "scan.skipped", "head-moved", "the head moved; its push starts its steps");
  }
  if (isSettled(outcome)) {
    const row = [threadKey, SHADOW_VULNS_EFFECT, commit] as const;
    // Confirmed, not recorded once: a later check takes the place of one that is too old.
    await deps.effects.reserve(...row, commit);
    await deps.effects.confirm(...row, {
      ...{ outcome, config: settings.config, at: startedAt.toISOString(), [SHADOW_FLAG]: true },
    });
    return {
      ...{ kind: "done", reason: "scanned", summary: "shadow mode: the stored fix was scanned" },
      followUps: [wake],
    };
  }
  const tries = (await tried(deps, at)) + 1;
  const delay = outcome === "gone" ? undefined : RETRY_AFTER_MS[tries - 1];
  if (delay !== undefined) {
    const row = tryKey(threadKey, pull.headSha, tries, `unpushed:${commit}`);
    await recordFact(deps, scope, row, {});
    const again: NewJob = {
      ...unpushedJob("run.scan", threadKey, pull.headSha, commit),
      availableAt: new Date(deps.clock.now().getTime() + delay),
    };
    return {
      ...{ kind: "done", reason: "scan-again", summary: "a scan did not complete" },
      followUps: [again],
    };
  }
  await recordFact(deps, scope, endedKey(at), {});
  return { kind: "done", reason: "scan-failed", summary: "a scan failed", followUps: [wake] };
}
