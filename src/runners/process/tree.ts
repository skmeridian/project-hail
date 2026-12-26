import { execFile } from "node:child_process";

/** Result of a helper command. `code` is null when it could not run or was cut off. */
export interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
}

/**
 * Runs a fixed operating-system helper (`taskkill`, `ps`, PowerShell) and
 * never rejects. Injected so the kill and listing logic is testable without
 * the real tools. Callers pass constants and numbers only, never caller text.
 */
export type Exec = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ExecResult>;

/** How long a helper that was told to stop may still hold its caller. */
const EXEC_GIVE_UP_MS = 5_000;

/**
 * The real {@link Exec}: no shell, hidden window, bounded time and output.
 * The bound holds even when the helper cannot be stopped: the caller then
 * gets "could not run" and no longer waits.
 */
export const nodeExec: Exec = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    const giveUp = setTimeout(
      () => resolve({ code: null, stdout: "" }),
      timeoutMs + EXEC_GIVE_UP_MS,
    );
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        clearTimeout(giveUp);
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resolve({ code, stdout });
      },
    );
  });

/** One row of the host's process table. */
export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  /** When the process started, in epoch milliseconds; null when the system would not say. */
  readonly startedAtMs: number | null;
  /** The CPU time it has used so far; absent when the system would not say. */
  readonly cpuMs?: number;
  /** The name of its program, without a path or arguments; absent when the system would not say. */
  readonly name?: string;
}

/** Parses `[[dd-]hh:]mm:ss` as printed by `ps` for `etime` and `time`; macOS adds hundredths to `time`. */
function parseElapsed(text: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/u.exec(text);
  if (match === null) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return ((((days ?? 0) * 24 + (hours ?? 0)) * 60 + (minutes ?? 0)) * 60 + (seconds ?? 0)) * 1000;
}

/**
 * Parses the output of `ps -A -o pid=,ppid=,etime=,time=,comm=` (Linux, macOS, BSD).
 * Accepts LF and CRLF; lines that do not fit are skipped, never guessed at.
 */
export function parsePsTable(text: string, nowMs: number): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(\S+)(?:\s+(\S.*?))?)?\s*$/u.exec(line);
    if (match === null) continue;
    const elapsed = parseElapsed(match[3] ?? "");
    const cpuMs = parseElapsed(match[4] ?? "");
    // macOS prints the path of the program.
    const name = match[5]?.replace(/^\/.*\//u, "");
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      startedAtMs: elapsed === null ? null : nowMs - elapsed,
      ...(cpuMs === null ? {} : { cpuMs }),
      ...(name === undefined ? {} : { name }),
    });
  }
  return rows;
}

/** .NET ticks (100 ns since year 1) at the Unix epoch. */
const EPOCH_TICKS = 621_355_968_000_000_000n;

/**
 * PowerShell that prints one `pid ppid ticks c<cpu> name` line per process. Ticks are UTC and empty when
 * unknown; the CPU time is in units of 100 ns, and empty when unknown.
 */
export const WINDOWS_LIST_SCRIPT =
  "Get-CimInstance Win32_Process | ForEach-Object { " +
  "$t = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().Ticks } else { '' }; " +
  "$c = if ($null -ne $_.UserModeTime) { $_.UserModeTime + $_.KernelModeTime } else { '' }; " +
  '"$($_.ProcessId) $($_.ParentProcessId) $t c$c $($_.Name)" }';

/** Parses the lines printed by {@link WINDOWS_LIST_SCRIPT}. Accepts LF and CRLF. */
export function parseWindowsTable(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?(?:\s+c(\d*)(?:\s+(\S.*?))?)?\s*$/u.exec(line);
    if (match === null) continue;
    const ticks = match[3];
    const cpu = match[4] ?? "";
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      startedAtMs: ticks === undefined ? null : Number((BigInt(ticks) - EPOCH_TICKS) / 10_000n),
      ...(cpu === "" ? {} : { cpuMs: Number(cpu) / 10_000 }),
      ...(match[5] === undefined ? {} : { name: match[5] }),
    });
  }
  return rows;
}

/** Lists the host's processes, or null when the listing tool failed (callers then act on nothing). */
export async function listProcesses(
  exec: Exec,
  platform: NodeJS.Platform,
  nowMs: number,
): Promise<ProcessRow[] | null> {
  if (platform === "win32") {
    const result = await exec(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_LIST_SCRIPT],
      30_000,
    );
    return result.code === 0 ? parseWindowsTable(result.stdout) : null;
  }
  const result = await exec("ps", ["-A", "-o", "pid=,ppid=,etime=,time=,comm="], 15_000);
  return result.code === 0 ? parsePsTable(result.stdout, nowMs) : null;
}

/** Sends a signal; throws like `process.kill`. Injected so the POSIX sequence is testable. */
export type SignalFn = (pid: number, signal: NodeJS.Signals | 0) => void;

/** Dependencies of {@link createTreeKiller}. Every field has a real default. */
export interface TreeKillerOptions {
  readonly platform?: NodeJS.Platform;
  readonly exec?: Exec;
  readonly signal?: SignalFn;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** How long a tree gets to stop after the polite signal before it is killed outright. */
  readonly termGraceMs?: number;
  /** How long to wait for a killed tree to disappear before giving up waiting. */
  readonly killWaitMs?: number;
}

/** Kills whole process trees and answers liveness questions. */
export interface TreeKiller {
  /**
   * Kills the tree rooted at `pid`. Always resolves within a bounded time:
   * true when the root was there and is gone, false when there was nothing to
   * kill or, on Windows, when the root is still there.
   */
  killTree(pid: number): Promise<boolean>;
  /** True while a process with this pid exists. */
  isAlive(pid: number): boolean;
  /**
   * POSIX: kills what is left of the process group a root led, after the root
   * exited by itself. A no-op on Windows, which has no process groups.
   */
  killGroup(rootPid: number): Promise<void>;
  /** Kills the given processes outright (on Windows with their trees) and waits for them to go. */
  killPids(pids: readonly number[]): Promise<void>;
  /** The host's process table, or null when it could not be read. */
  list(): Promise<ProcessRow[] | null>;
}

const POLL_MS = 25;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/**
 * Builds the tree killer for a platform.
 *
 * Invariants: it never signals pid 0, 1, a negative id or this process, so a
 * corrupt id cannot take the host down; on POSIX a tree is a process group
 * (children are started as group leaders) and gets SIGTERM, a grace period,
 * then SIGKILL; on Windows it is `taskkill /T /F`. A child's own `kill` is
 * never trusted to remove anything but the one process.
 */
export function createTreeKiller(options: TreeKillerOptions = {}): TreeKiller {
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? nodeExec;
  const signal: SignalFn = options.signal ?? ((pid, sig) => void process.kill(pid, sig));
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const termGraceMs = options.termGraceMs ?? 2_000;
  const killWaitMs = options.killWaitMs ?? 5_000;

  const valid = (pid: number): boolean => Number.isInteger(pid) && pid > 1 && pid !== process.pid;

  /** True when the target (a pid, or a negative process-group id) still exists. */
  const exists = (target: number): boolean => {
    try {
      signal(target, 0);
      return true;
    } catch (error) {
      return errorCode(error) === "EPERM";
    }
  };

  const send = (target: number, sig: NodeJS.Signals): boolean => {
    try {
      signal(target, sig);
      return true;
    } catch {
      return false;
    }
  };

  const waitGone = async (target: number, limitMs: number): Promise<boolean> => {
    const deadline = now() + limitMs;
    while (exists(target)) {
      if (now() >= deadline) return false;
      await sleep(POLL_MS);
    }
    return true;
  };

  const taskkill = async (pids: readonly number[]): Promise<number | null> => {
    const args = pids.flatMap((pid) => ["/PID", String(pid)]);
    return (await exec("taskkill", [...args, "/T", "/F"], 30_000)).code;
  };

  const killPosix = async (pid: number): Promise<boolean> => {
    let target = -pid;
    if (!send(target, "SIGTERM")) {
      // Not a group leader (or the group is gone): fall back to the one process.
      target = pid;
      if (!send(target, "SIGTERM")) return false;
    }
    if (await waitGone(target, termGraceMs)) return true;
    send(target, "SIGKILL");
    await waitGone(target, killWaitMs);
    return true;
  };

  const killWindows = async (pid: number): Promise<boolean> => {
    if (!exists(pid)) return false;
    const code = await taskkill([pid]);
    // Nothing more is done by id: Windows gives ids away at once, and a root whose children were
    // ended first often ends by itself while taskkill runs, which taskkill reports as a failure.
    await waitGone(pid, killWaitMs);
    return code === 0 || !exists(pid);
  };

  return {
    isAlive: (pid) => valid(pid) && exists(pid),

    killTree: async (pid) => {
      if (!valid(pid)) return false;
      return platform === "win32" ? killWindows(pid) : killPosix(pid);
    },

    killGroup: async (rootPid) => {
      if (platform === "win32" || !valid(rootPid)) return;
      if (send(-rootPid, "SIGKILL")) await waitGone(-rootPid, killWaitMs);
    },

    killPids: async (pids) => {
      const targets = pids.filter((pid) => valid(pid) && exists(pid));
      if (targets.length === 0) return;
      if (platform === "win32") await taskkill(targets);
      else for (const pid of targets) send(pid, "SIGKILL");
      await Promise.all(targets.map((pid) => waitGone(pid, killWaitMs)));
    },

    list: () => listProcesses(exec, platform, now()),
  };
}
