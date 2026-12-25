import { readlink } from "node:fs/promises";
import path from "node:path";

import type { Exec, ProcessRow } from "./tree.js";

/** Slack when comparing start times: clocks differ and `ps` reports whole seconds. */
export const START_SLACK_MS = 2_500;

/**
 * The slack on Windows, whose process table has exact start times. It must be
 * small there: Windows gives a freed process id to the next process at once.
 */
export const WINDOWS_START_SLACK_MS = 50;

/**
 * Remembers every process a root started, directly or indirectly, across
 * repeated looks at the process table.
 *
 * It exists because a tree kill only reaches what is still attached: a
 * watcher, a language server or a test worker that detached itself (its own
 * session, or a parent that already exited) is invisible to a process-group
 * signal and to `taskkill /T`. Seeing it while its parent chain was still
 * intact is what lets the host remove it at the end.
 *
 * Invariants: a process is recorded only when its start time is known and
 * not earlier than its parent's, and it is reported as a survivor only while
 * the same pid still has the same start time. Process ids are reused, so a
 * pid alone never gets anything killed. Once the root has ended, whatever
 * carries its pid is a stranger, and so is a child of that pid that started
 * after the end.
 */
export class DescendantLog {
  private readonly rootPid: number;
  private readonly rootStartedAtMs: number;
  private readonly slackMs: number;
  private readonly known = new Map<number, number>();

  constructor(rootPid: number, rootStartedAtMs: number, slackMs: number = START_SLACK_MS) {
    this.slackMs = slackMs;
    this.rootPid = rootPid;
    this.rootStartedAtMs = rootStartedAtMs;
  }

  /**
   * Records the descendants visible in this process table. `rootEndedAtMs` is
   * when the root ended, or null when the table was asked for before that.
   */
  observe(rows: readonly ProcessRow[], rootEndedAtMs: number | null = null): void {
    const current = new Map(rows.map((row) => [row.pid, row]));
    // A remembered pid now carrying another start time was reused by a stranger: forget it.
    for (const [pid, startedAtMs] of this.known) {
      const row = current.get(pid);
      if (row !== undefined && !this.sameStart(row.startedAtMs, startedAtMs))
        this.known.delete(pid);
    }
    const rootRow = current.get(this.rootPid);
    const rootReused =
      rootEndedAtMs === null &&
      rootRow !== undefined &&
      rootRow.startedAtMs !== null &&
      rootRow.startedAtMs > this.rootStartedAtMs + this.slackMs;
    // After the end, only what started before it, and before a stranger took the pid, is the root's.
    const until =
      rootEndedAtMs === null
        ? Number.POSITIVE_INFINITY
        : Math.min(rootEndedAtMs + this.slackMs, rootRow?.startedAtMs ?? Number.POSITIVE_INFINITY);
    const parents = new Map(this.known);
    if (!rootReused) parents.set(this.rootPid, this.rootStartedAtMs);

    for (let grew = true; grew;) {
      grew = false;
      for (const row of rows) {
        const parentStart = parents.get(row.ppid);
        if (parentStart === undefined || parents.has(row.pid) || row.pid === this.rootPid) continue;
        if (row.startedAtMs === null || row.startedAtMs < parentStart - this.slackMs) continue;
        if (row.ppid === this.rootPid && row.startedAtMs >= until) continue;
        parents.set(row.pid, row.startedAtMs);
        this.known.set(row.pid, row.startedAtMs);
        grew = true;
      }
    }
  }

  /** Recorded descendants that are still running, by this process table. */
  survivors(rows: readonly ProcessRow[]): number[] {
    return rows
      .filter((row) => {
        const startedAtMs = this.known.get(row.pid);
        return startedAtMs !== undefined && this.sameStart(row.startedAtMs, startedAtMs);
      })
      .map((row) => row.pid);
  }

  private sameStart(a: number | null, b: number): boolean {
    return a !== null && Math.abs(a - b) <= this.slackMs;
  }
}

/** True when `candidate` is `dir` or lies inside it. Case-insensitive on Windows. */
export function isInsideDir(dir: string, candidate: string, platform: NodeJS.Platform): boolean {
  const lib = platform === "win32" ? path.win32 : path.posix;
  const fold = (text: string): string => (platform === "win32" ? text.toLowerCase() : text);
  const relative = lib.relative(fold(lib.resolve(dir)), fold(lib.resolve(candidate)));
  return relative === "" || (!relative.startsWith("..") && !lib.isAbsolute(relative));
}

/** The pid and every ancestor of it, by this process table. Used to keep the host itself off any kill list. */
export function ancestryOf(rows: readonly ProcessRow[], pid: number): Set<number> {
  const parentOf = new Map(rows.map((row) => [row.pid, row.ppid]));
  const chain = new Set<number>();
  for (
    let at: number | undefined = pid;
    at !== undefined && !chain.has(at);
    at = parentOf.get(at)
  ) {
    chain.add(at);
  }
  return chain;
}

/**
 * Processes that could be leftovers of a run by age alone: started no earlier
 * than the run, and neither the host nor one of its ancestors. Their working
 * directory decides the rest.
 */
export function sweepCandidates(
  rows: readonly ProcessRow[],
  notBeforeMs: number,
  hostPid: number,
): number[] {
  const protectedPids = ancestryOf(rows, hostPid);
  return rows
    .filter(
      (row) =>
        row.pid > 1 &&
        !protectedPids.has(row.pid) &&
        row.startedAtMs !== null &&
        row.startedAtMs >= notBeforeMs - START_SLACK_MS,
    )
    .map((row) => row.pid);
}

/** Reads the working directory of processes. Missing entries mean "could not tell". */
export type CwdReader = (pids: readonly number[]) => Promise<Map<number, string>>;

/** Parses `lsof -a -d cwd -Fpn` output: a `p<pid>` line followed by an `n<path>` line. LF and CRLF. */
export function parseLsofCwd(text: string): Map<number, string> {
  const found = new Map<number, string>();
  let pid: number | null = null;
  for (const line of text.split(/\r?\n/u)) {
    if (/^p\d+$/u.test(line)) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null) found.set(pid, line.slice(1));
  }
  return found;
}

/**
 * The working-directory reader for a platform: `/proc` on Linux, `lsof` on
 * other POSIX systems. There is none on Windows (null): Windows offers no way
 * to ask without native code, so no sweep by working directory exists there
 * and the job object is what removes strays.
 */
export function createCwdReader(platform: NodeJS.Platform, exec: Exec): CwdReader | null {
  if (platform === "win32") return null;
  if (platform === "linux") {
    return async (pids) => {
      const found = new Map<number, string>();
      await Promise.all(
        pids.map(async (pid) => {
          try {
            const target = await readlink(`/proc/${String(pid)}/cwd`);
            found.set(pid, target.replace(/ \(deleted\)$/u, ""));
          } catch {
            // Gone already, or not ours to inspect.
          }
        }),
      );
      return found;
    };
  }
  return async (pids) => {
    if (pids.length === 0) return new Map();
    const result = await exec("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], 15_000);
    return parseLsofCwd(result.stdout);
  };
}
