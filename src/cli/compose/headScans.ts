import type { ScanKind, ScanResultStore, ScanSubject } from "../../core/scanResultsPg.js";
import type { Clock, Logger } from "../../core/types.js";
import { classifyError } from "../../core/types.js";
import type { SecuritySettings } from "../../security/fromConfig.js";
import { needsCiScripts } from "../../security/riskyChanges.js";
import {
  judgeCalledScripts,
  judgeSecretScan,
  judgeVulnerabilities,
  scriptScanDigest,
  secretScanDigest,
  vulnScanDigest,
} from "../../security/outcome.js";
import type { JudgedScan, ScanOutcome } from "../../security/outcome.js";
import { listFindings, safePath } from "../../security/gate.js";
import { scanDiff } from "../../security/scan.js";
import { evaluateVulnPolicy } from "../../security/vuln/policy.js";
import type { SourceReport } from "../../security/vuln/policy.js";
import type { VulnSource } from "../../security/vuln/types.js";
import type { CiFiles } from "../../workspace/ciFiles.js";
import { HeadMovedError } from "../../workspace/types.js";

/** The longest history, in characters, that is scanned. A longer one is unreadable: the scan would hold up the worker. */
export const MAX_HISTORY_CHARS = 16 * 1024 * 1024;
/** Findings written to the log, one event each. All of them are counted. */
const MAX_LOGGED = 20;

/** The outcome of one scan, for the commit it is about. */
export interface ScanAnswer {
  readonly head: string;
  /** `pending`: there is no result, and this call makes none. */
  readonly outcome: ScanOutcome | "pending";
  /** The findings of a secret scan that blocks, as lines for a notice, or the files the scan of the scripts found. */
  readonly found?: readonly string[];
}

/** The scans of a head. */
export interface HeadScans {
  readonly secrets: ScanAnswer;
  readonly vulnerabilities: ScanAnswer;
  /** `blocked`: the change touches a script that CI calls. Present only where a rule asks. */
  readonly scripts?: ScanAnswer;
  /** What the answers depend on, as one text (`ScanReading.request`). Absent when that could not be told. */
  readonly request?: string;
}

/** A pull request head that is checked out, as far as the scans need it. */
export interface ScanCheckout {
  /** The tip of the base branch that was fetched with the head. */
  readonly base: string;
  /** What each commit adds that the head has and the base does not. */
  history(): Promise<string>;
  /** Directories with the files of the head, and of the commit it was branched from. Made on the first call. */
  trees(): Promise<{ readonly head: string; readonly base: string; readonly mergeBase: string }>;
  /** What the scan of the scripts that CI calls compares. */
  ciFiles(): Promise<CiFiles>;
  /**
   * For each scan, whether it would be given nothing now that it was not given
   * when the base's tip was `from`. Rejects when that cannot be told.
   */
  sameInputSince(from: string): Promise<Readonly<Record<Exclude<ScanKind, "scripts">, boolean>>>;
  /** The configured audit commands, bound to this checkout. */
  readonly sources: readonly VulnSource[];
}

/** What is asked about one head. */
export interface HeadScanRequest {
  readonly threadKey: string;
  /** The immutable repository id, or null when it is not known: nothing may then be stored or looked up. */
  readonly repoId: string | null;
  readonly pr: number;
  readonly head: string;
  readonly settings: SecuritySettings;
  /** The tip of the base branch now, or null when there is none. */
  baseTip(): Promise<string | null>;
  /** Checks the head out for the length of `use`. Null: only stored results are read. */
  readonly checkout: (<T>(use: (checkout: ScanCheckout) => Promise<T>) => Promise<T>) | null;
  readonly signal: AbortSignal;
}

/** What {@link scanHead} is built on. */
export interface HeadScanDeps {
  readonly store: ScanResultStore;
  readonly clock: Clock;
  readonly log: Logger;
}

/** Logs a scan that ended, and its findings. */
export function logScan(
  log: Logger,
  at: { readonly thread: string; readonly head: string; readonly kind: ScanKind },
  { outcome, findings }: JudgedScan,
): void {
  log.event("scan.done", { ...at, outcome, findings: findings.length });
  for (const finding of findings.slice(0, MAX_LOGGED)) {
    const { path, ...rest } = finding;
    const file = typeof path === "string" ? { path: safePath(path) } : {};
    log.event("scan.finding", { thread: at.thread, kind: at.kind, ...rest, ...file });
  }
}

/** The answer for a result, stored or new. One that names files says which. Pure. */
function answerFor(
  head: string,
  kind: ScanKind,
  { outcome, findings }: Pick<JudgedScan, "outcome" | "findings">,
): ScanAnswer {
  if (kind === "vulnerabilities" || outcome !== "blocked") return { head, outcome };
  if (kind === "scripts") return { head, outcome, found: findings.map(({ path }) => String(path)) };
  const found = listFindings(
    findings.map(({ rule, path, line, commit }) => ({
      ...{ ruleId: String(rule), path: String(path), line: Number(line) },
      ...(commit === undefined ? {} : { commit: String(commit) }),
    })),
  );
  return { head, outcome, found };
}

/** Errors that say "not now" about the job, and nothing about the scan. */
export function endsJob(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const { retryClass } = classifyError(error);
  return retryClass === "rate-limited" || retryClass === "paused" || retryClass === "lease-lost";
}

export const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : "error";

async function scanSecrets(
  settings: SecuritySettings,
  checkout: ScanCheckout,
): Promise<JudgedScan> {
  const history = await checkout.history();
  if (history.length > MAX_HISTORY_CHARS) return { outcome: "unreadable", findings: [] };
  return judgeSecretScan(scanDiff(history, settings.secrets));
}

/** Whether the change touches a script that CI calls. */
async function scanScripts(checkout: ScanCheckout): Promise<JudgedScan> {
  const { changed, definitions, manifest } = await checkout.ciFiles();
  return judgeCalledScripts(changed, definitions, manifest);
}

export async function scanVulnerabilities(
  settings: SecuritySettings,
  checkout: ScanCheckout,
  head: string,
): Promise<JudgedScan> {
  const { sourceIds, vulnPolicy } = settings;
  const reports: SourceReport[] = [];
  if (checkout.sources.length > 0) {
    const trees = await checkout.trees();
    // One after the other: audit tools are heavy, and may share a cache.
    for (const source of checkout.sources) {
      const scanned = await source.scan({ workspaceDir: trees.head, commit: head });
      const base = scanned.ok
        ? await source.scan({ workspaceDir: trees.base, commit: trees.mergeBase })
        : undefined;
      reports.push({
        source: source.id,
        reports: source.reports,
        head: scanned,
        ...(base === undefined ? {} : { base }),
      });
    }
  }
  return judgeVulnerabilities(
    evaluateVulnPolicy(reports, vulnPolicy, sourceIds),
    vulnPolicy.required,
  );
}

/**
 * The outcome of the secret scan, the vulnerability check and, where a rule
 * asks, the scan for changed scripts that CI calls, for one head:
 * remembered where a result for exactly this head, base and configuration
 * exists, scanned now otherwise.
 *
 * Invariants:
 * - Fails closed. An error, a time limit, a missing tool, a text that is too
 *   long or incomplete, an unknown repository id and a worker that cannot
 *   check out are `unreadable`, never clean, and are not remembered.
 * - A scan the operator switched off is `not-scanned`.
 * - Every answer names the commit it is about. When the head has moved, the
 *   answer names another commit than the one asked for, and the gate plans
 *   again.
 * - A result is stored behind the ownership fence. When this instance no
 *   longer owns the repository, the job ends without an answer.
 * - After the base moved, a clean result is kept only when the checkout shows
 *   that a scan would be given nothing new, and it keeps its age. A result
 *   that blocks, and any doubt, is scanned again. So is every scan of the
 *   scripts: the CI definitions are the base's.
 * - Nothing that matched is logged or stored: rule, file, line and commit.
 */
export async function scanHead(deps: HeadScanDeps, request: HeadScanRequest): Promise<HeadScans> {
  const { store, clock, log } = deps;
  const { head, settings, signal, repoId, threadKey } = request;
  const kinds: readonly ScanKind[] = ["secrets", "vulnerabilities", "scripts"];
  const wanted = {
    scripts: settings.riskRules.some(needsCiScripts),
    secrets: settings.scanPullRequests,
    vulnerabilities: settings.sourceIds.length > 0,
  };
  const digests = {
    scripts: scriptScanDigest(),
    secrets: secretScanDigest(settings),
    vulnerabilities: vulnScanDigest(settings),
  };
  const answers: { -readonly [Kind in ScanKind]?: ScanAnswer } & Omit<HeadScans, "request"> = {
    secrets: { head, outcome: wanted.secrets ? "unreadable" : "not-scanned" },
    vulnerabilities: { head, outcome: wanted.vulnerabilities ? "unreadable" : "not-scanned" },
    ...(wanted.scripts ? { scripts: { head, outcome: "unreadable" } } : {}),
  };
  const failed = (kind: ScanKind | "all", reason: string): void => {
    log.event("scan.failed", { thread: threadKey, head, kind, reason });
  };
  let names: string | undefined;
  const named = (): HeadScans => ({
    ...answers,
    ...(names === undefined ? {} : { request: names }),
  });
  if (!kinds.some((kind) => wanted[kind])) return answers;
  if (repoId === null) {
    failed("all", "repository-id-unknown");
    return answers;
  }
  const subject = (kind: ScanKind, base: string): ScanSubject => ({
    ...{ repoId, pr: request.pr, kind, head, base },
    configHash: digests[kind],
  });

  const maxAge = (kind: ScanKind) =>
    kind === "vulnerabilities" ? settings.vulnMaxAgeMs : undefined;

  const keepsResult = async (kind: ScanKind, checkout: ScanCheckout): Promise<boolean> => {
    if (kind === "scripts") return false;
    const now = subject(kind, checkout.base);
    const from = await store.cleanAtOtherBase(now, maxAge(kind));
    if (from === null) return false;
    try {
      if (!(await checkout.sameInputSince(from))[kind]) return false;
    } catch (error) {
      if (endsJob(error, signal)) throw error;
      return false;
    }
    signal.throwIfAborted();
    if (!(await store.moveToBase(threadKey, now, from))) return false;
    log.event("scan.kept", { thread: threadKey, head, kind, base: checkout.base });
    answers[kind] = { head, outcome: "clean" };
    return true;
  };

  const scan = async (kind: ScanKind, checkout: ScanCheckout): Promise<void> => {
    if (await keepsResult(kind, checkout)) return;
    const startedAt = clock.now().getTime();
    let judged: JudgedScan;
    try {
      if (kind === "secrets") judged = await scanSecrets(settings, checkout);
      else if (kind === "scripts") judged = await scanScripts(checkout);
      else judged = await scanVulnerabilities(settings, checkout, head);
    } catch (error) {
      if (endsJob(error, signal)) throw error;
      failed(kind, errorName(error));
      return;
    }
    signal.throwIfAborted();
    const { outcome, findings } = judged;
    logScan(log, { thread: threadKey, head, kind }, judged);
    if (outcome === "clean" || outcome === "blocked") {
      const elapsedMs = clock.now().getTime() - startedAt;
      const result = { outcome, findings };
      await store.save(threadKey, subject(kind, checkout.base), result, elapsedMs);
    }
    answers[kind] = answerFor(head, kind, judged);
  };

  try {
    const base = await request.baseTip();
    if (base === null) {
      failed("all", "no-base-branch");
      return answers;
    }
    const aged = await store.scannedAt(subject("vulnerabilities", base));
    const scripts = wanted.scripts ? [digests.scripts] : [];
    names = [base, digests.secrets, digests.vulnerabilities, ...scripts, aged ?? "none"].join(":");
    const missing: ScanKind[] = [];
    for (const kind of kinds) {
      if (!wanted[kind]) continue;
      const known = await store.find(subject(kind, base), maxAge(kind));
      if (known === null) missing.push(kind);
      else answers[kind] = answerFor(head, kind, known);
    }
    if (missing.length === 0) return named();
    if (request.checkout === null) {
      for (const kind of missing) answers[kind] = { head, outcome: "pending" };
      return named();
    }
    await request.checkout(async (checkout) => {
      for (const kind of missing) await scan(kind, checkout);
    });
  } catch (error) {
    if (endsJob(error, signal)) throw error;
    if (error instanceof HeadMovedError) {
      const moved = { head: error.actual ?? "", outcome: "unreadable" } as const;
      const scripts = wanted.scripts ? { scripts: moved } : {};
      return { secrets: moved, vulnerabilities: moved, ...scripts };
    }
    failed("all", errorName(error));
  }
  return named();
}
