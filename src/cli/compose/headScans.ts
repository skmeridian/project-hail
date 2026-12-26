import type { ScanKind, ScanResultStore, ScanSubject } from "../../core/scanResultsPg.js";
import type { Clock, JsonValue, Logger } from "../../core/types.js";
import { classifyError } from "../../core/types.js";
import type { BaseChange } from "../../pipeline/gate/index.js";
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
import type { BaseMerges, JudgedMerge } from "../../workspace/baseMerges.js";
import type { CiFiles } from "../../workspace/ciFiles.js";
import { HeadMovedError } from "../../workspace/types.js";
import { baseChangesOf, judgeBaseMerges, keptMerges, knownMerges } from "./baseChanges.js";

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
  /** Only of the scan `base-changes`: what it found, also when nothing of it blocks. */
  readonly baseChanges?: readonly BaseChange[];
}

/** The scans of a head. */
export interface HeadScans {
  readonly secrets: ScanAnswer;
  readonly vulnerabilities: ScanAnswer;
  /** `blocked`: the change touches a script that CI calls. Present only where a rule asks. */
  readonly scripts?: ScanAnswer;
  /**
   * `blocked`: a merge of the base left out a change of it, or could not be
   * judged for a reason that will not change. A run that ran out of time is
   * `unreadable` unless a change was lost. Present only where it is asked for.
   */
  readonly "base-changes"?: ScanAnswer;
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
  sameInputSince(from: string): Promise<Readonly<Record<"secrets" | "vulnerabilities", boolean>>>;
  /**
   * Compares the merges of the base branch in the head. `known`: what earlier
   * scans found out about single merges. `ignored`: the files left out of it.
   */
  baseMerges(
    known: readonly JudgedMerge[],
  ): Promise<{ readonly seen: BaseMerges; readonly ignored: readonly string[] }>;
  /** Whether the head has the same merges of the base as when the base's tip was `from`. */
  sameMergesSince(from: string): Promise<boolean>;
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
  /** Asks for the scan of the merges of the base branch. Absent: nobody needs it. */
  readonly baseChanges?: {
    /** What the comparison depends on besides the commits. */
    readonly digest: string;
    /** Whether the code host says that there is no merge at all: then nothing has to be checked out. */
    hasNoMerge(): Promise<boolean>;
  };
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

const CLEAN = { outcome: "clean", findings: [] } as const;

/**
 * Logs a scan that ended, and its findings. The lines a base change lost are
 * left out: they are untrusted text, and they are never logged.
 */
export function logScan(
  log: Logger,
  at: { readonly thread: string; readonly head: string; readonly kind: ScanKind },
  { outcome, findings }: JudgedScan,
): void {
  log.event("scan.done", { ...at, outcome, findings: findings.length });
  for (const finding of findings.slice(0, MAX_LOGGED)) {
    const fields: { [key: string]: JsonValue } = {};
    for (const [name, value] of Object.entries(finding)) {
      if (name === "missing") continue;
      if (name === "path" && typeof value === "string") fields["path"] = safePath(value);
      else if (name !== "path") fields[name] = value;
    }
    log.event("scan.finding", { thread: at.thread, kind: at.kind, ...fields });
  }
}

/** The answer for a result, stored or new. One that names files says which. Pure. */
function answerFor(
  head: string,
  kind: ScanKind,
  { outcome, findings }: Pick<JudgedScan, "outcome" | "findings">,
): ScanAnswer {
  if (kind === "base-changes") return { head, outcome, baseChanges: baseChangesOf(findings) };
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

/** Whether a merge of the base in the head left out a change of the base. */
async function scanBaseMerges(
  { log }: HeadScanDeps,
  { threadKey, head }: HeadScanRequest,
  checkout: ScanCheckout,
  stored: unknown,
): Promise<JudgedScan & { readonly kept: JsonValue }> {
  const previous = knownMerges(stored);
  const { seen, ignored } = await checkout.baseMerges(previous);
  if (ignored.length > 0) {
    const files = ignored.slice(0, MAX_LOGGED).map(safePath);
    const at = { thread: threadKey, head, count: ignored.length };
    log.event("scan.base-changes.lockfiles-left-out", { ...at, files });
  }
  const judged = judgeBaseMerges(seen);
  // A run that ran out of time did not reach every merge. Keep the ones it
  // already knew, or the next run starts again at the same place.
  const key = (one: Pick<JudgedMerge, "merge" | "fromBase">): string =>
    [one.merge, ...one.fromBase].join(" ");
  const reached = new Set(seen.judged.map(key));
  const learned = judged.remember
    ? seen.judged
    : [...seen.judged, ...previous.filter((one) => !reached.has(key(one)))];
  return { ...judged, kept: keptMerges(learned) };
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
 * asks, the scan for changed scripts that CI calls and the one of the merges
 * of the base branch, for one head:
 * remembered where a result for exactly this head, base and configuration
 * exists, scanned now otherwise.
 *
 * Invariants:
 * - Fails closed. An error, a time limit, a missing tool, a text that is too
 *   long or incomplete, an unknown repository id and a worker that cannot
 *   check out are `unreadable`, never clean, and are not remembered. A
 *   base-changes run that ran out of time is not remembered either: with
 *   nothing lost it is `unreadable` and asked again, a limited number of
 *   times; with a lost change it is `blocked`. What it learned about single
 *   merges is kept.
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
 * - A pull request without any merge needs no checkout for the scan of the
 *   merges, when the code host's complete list of commits says so.
 * - Nothing that matched a secret is logged or stored: rule, file, line and
 *   commit. The lines a base change lost are stored, bounded, and never logged.
 */
export async function scanHead(deps: HeadScanDeps, request: HeadScanRequest): Promise<HeadScans> {
  const { store, clock, log } = deps;
  const { head, settings, signal, repoId, threadKey } = request;
  const kinds: readonly ScanKind[] = ["secrets", "vulnerabilities", "scripts", "base-changes"];
  const wanted = {
    scripts: settings.riskRules.some(needsCiScripts),
    secrets: settings.scanPullRequests,
    vulnerabilities: settings.sourceIds.length > 0,
    "base-changes": request.baseChanges !== undefined,
  };
  const digests = {
    scripts: scriptScanDigest(),
    secrets: secretScanDigest(settings),
    vulnerabilities: vulnScanDigest(settings),
    "base-changes": request.baseChanges?.digest ?? "",
  };
  const answers: { -readonly [Kind in ScanKind]?: ScanAnswer } & Omit<HeadScans, "request"> = {
    secrets: { head, outcome: wanted.secrets ? "unreadable" : "not-scanned" },
    vulnerabilities: { head, outcome: wanted.vulnerabilities ? "unreadable" : "not-scanned" },
    ...(wanted.scripts ? { scripts: { head, outcome: "unreadable" } } : {}),
    ...(wanted["base-changes"] ? { "base-changes": { head, outcome: "unreadable" } } : {}),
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
      const same =
        kind === "base-changes"
          ? await checkout.sameMergesSince(from)
          : (await checkout.sameInputSince(from))[kind];
      if (!same) return false;
    } catch (error) {
      if (endsJob(error, signal)) throw error;
      return false;
    }
    signal.throwIfAborted();
    if (!(await store.moveToBase(threadKey, now, from))) return false;
    log.event("scan.kept", { thread: threadKey, head, kind, base: checkout.base });
    answers[kind] = answerFor(head, kind, (await store.find(now)) ?? CLEAN);
    return true;
  };

  const scan = async (kind: ScanKind, checkout: ScanCheckout): Promise<void> => {
    if (await keepsResult(kind, checkout)) return;
    const startedAt = clock.now().getTime();
    let judged: JudgedScan & { readonly kept?: JsonValue; readonly remember?: boolean };
    try {
      if (kind === "secrets") judged = await scanSecrets(settings, checkout);
      else if (kind === "scripts") judged = await scanScripts(checkout);
      else if (kind === "base-changes") {
        const stored = await store.kept(subject(kind, checkout.base));
        judged = await scanBaseMerges(deps, request, checkout, stored);
      } else judged = await scanVulnerabilities(settings, checkout, head);
    } catch (error) {
      if (endsJob(error, signal)) throw error;
      failed(kind, errorName(error));
      return;
    }
    signal.throwIfAborted();
    const { outcome, findings, kept, remember } = judged;
    logScan(log, { thread: threadKey, head, kind }, judged);
    const answered = (outcome === "clean" || outcome === "blocked") && remember !== false;
    if (answered) {
      const elapsedMs = clock.now().getTime() - startedAt;
      const result = { outcome, findings };
      await store.save(threadKey, subject(kind, checkout.base), result, elapsedMs, kept);
    } else if (remember === false && kept !== undefined) {
      const { repoId: id, pr, configHash } = subject(kind, checkout.base);
      await store.keep(threadKey, { repoId: id, pr, kind, configHash }, kept);
    }
    answers[kind] = answerFor(head, kind, judged);
  };

  /** A list that cannot be read decides nothing: the checkout has the commits. */
  const noMergeAtAll = async (): Promise<boolean> => {
    try {
      return (await request.baseChanges?.hasNoMerge()) === true;
    } catch (error) {
      if (endsJob(error, signal)) throw error;
      return false;
    }
  };

  try {
    const base = await request.baseTip();
    if (base === null) {
      failed("all", "no-base-branch");
      return answers;
    }
    const aged = await store.scannedAt(subject("vulnerabilities", base));
    const optional = (["scripts", "base-changes"] as const).filter((kind) => wanted[kind]);
    const asked = ["secrets", "vulnerabilities", ...optional] as const;
    names = [base, ...asked.map((kind) => digests[kind]), aged ?? "none"].join(":");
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
    if (missing.includes("base-changes") && (await noMergeAtAll())) {
      await store.save(threadKey, subject("base-changes", base), CLEAN, 0);
      answers["base-changes"] = answerFor(head, "base-changes", CLEAN);
      missing.splice(missing.indexOf("base-changes"), 1);
      if (missing.length === 0) return named();
    }
    await request.checkout(async (checkout) => {
      for (const kind of missing) await scan(kind, checkout);
    });
  } catch (error) {
    if (endsJob(error, signal)) throw error;
    if (error instanceof HeadMovedError) {
      const moved = { head: error.actual ?? "", outcome: "unreadable" } as const;
      const merges = wanted["base-changes"] ? { "base-changes": moved } : {};
      const scripts = wanted.scripts ? { scripts: moved } : {};
      return { secrets: moved, vulnerabilities: moved, ...scripts, ...merges };
    }
    failed("all", errorName(error));
  }
  return named();
}
