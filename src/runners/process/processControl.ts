import { readFile, readdir } from "node:fs/promises";

import type { ProcessControl, ProcessIdentity } from "../../core/processRemover.js";
import { errorCode } from "../../util/fsConfine.js";
import { RUN_MARKER_ENV, isRunMarker } from "./marker.js";
import { nodeExec } from "./tree.js";
import type { Exec, TreeKiller } from "./tree.js";
import { launcherMarkerToken } from "./windowsJob.js";
import { controlGroupOf, parseRunAsProcess } from "./runAs.js";

/** The file reads process inspection needs on Linux. Injected so the parsing is testable anywhere. */
export interface ProcFs {
  /** The file's text, or null when its process is gone. Rejects when it could not be read. */
  readText(file: string): Promise<string | null>;
  /** Entry names of a directory. Rejects when it could not be read. */
  list(dir: string): Promise<string[]>;
}

/** Whether a failed read of `/proc/<pid>/…` proves that no process has the id (it may end during the read). */
const provesGone = (error: unknown): boolean => ["ENOENT", "ESRCH"].includes(errorCode(error));

const realProcFs: ProcFs = {
  readText: async (file) => {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if (provesGone(error)) return null;
      throw error;
    }
  },
  list: (dir) => readdir(dir),
};

/** Files of `/proc` read at once: a busy host has thousands, and a process may open only so many. */
const READS_AT_ONCE = 32;

async function inGroups<T, R>(
  items: readonly T[],
  size: number,
  each: (item: T) => Promise<R>,
): Promise<R[]> {
  const done: R[] = [];
  for (let from = 0; from < items.length; from += size) {
    done.push(...(await Promise.all(items.slice(from, from + size).map(each))));
  }
  return done;
}

/** Options of {@link createProcessControl}. */
export interface ProcessControlOptions {
  readonly killer: TreeKiller;
  readonly platform?: NodeJS.Platform;
  readonly exec?: Exec;
  readonly procFs?: ProcFs;
  /** Ends one process outright, without its tree. */
  readonly endProcess?: (pid: number) => void;
  /**
   * Asks the agent user to list or end processes that carry a marker. This
   * user cannot read another user's environment, so the janitor cannot see
   * those processes itself. `find` prints pids. `reap` ends only that marker.
   */
  readonly runAs?: {
    readonly call: (
      op: "find" | "reap",
      marker: string,
      directories?: readonly string[],
      workerCgroup?: string | null,
    ) => Promise<{ readonly code: number | null; readonly stdout: string }>;
  };
}

const UNREADABLE = "the state of the process could not be read";

/**
 * Reads a process's start time from Linux `/proc/<pid>/stat` text, in clock
 * ticks since boot, or null for a zombie. The command name sits in
 * parentheses and may itself contain spaces and parentheses, so fields are
 * counted from the LAST closing parenthesis.
 *
 * @throws when the text cannot be understood: that is no proof of anything.
 */
export function startTicksOfStat(stat: string): string | null {
  const fields = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/u);
  const state = fields[0];
  const ticks = fields[19];
  if (state === "Z") return null;
  if (ticks === undefined || !/^\d+$/u.test(ticks)) throw new Error(UNREADABLE);
  return ticks;
}

/** True when a Linux `environ` text (NUL-separated) carries exactly this run marker. */
export function environHasMarker(environ: string, marker: string): boolean {
  return environ.split("\0").includes(`${RUN_MARKER_ENV}=${marker}`);
}

const GONE = "gone";
/**
 * Prints the start time of a process, or `gone` when no process has the id.
 * Anything else, such as a process that may not be read, is no answer. It
 * walks the list because an id that does not exist is then no exception that
 * would have to be told from the others.
 */
function windowsInspectScript(pid: number): string {
  return (
    "foreach ($p in [System.Diagnostics.Process]::GetProcesses()) { " +
    `if ($p.Id -eq ${String(pid)}) { $t = $null; try { $t = $p.StartTime.ToFileTimeUtc() } catch { }; ` +
    `if ($t) { [string]$t } elseif ($p.HasExited) { '${GONE}' } else { 'unreadable' }; exit 0 } }; ` +
    `'${GONE}'`
  );
}

const POWERSHELL = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];
/** Lists `pid commandline` for every launcher; uses .NET only, so no PowerShell module is loaded. */
const WINDOWS_LAUNCHERS_SCRIPT =
  "[void][System.Reflection.Assembly]::LoadWithPartialName('System.Management'); " +
  "$q = [System.Management.ManagementObjectSearcher]::new(" +
  "\"SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'powershell.exe'\"); " +
  "foreach ($p in $q.Get()) { [Console]::Out.WriteLine([string]$p['ProcessId'] + ' ' + [string]$p['CommandLine']) }";

/**
 * The process operations the janitor's remover needs, for this host's
 * operating system.
 *
 * Invariants:
 * - A generation is the operating system's own start time of the process,
 *   read the same way every time, so the value recorded at spawn and the
 *   value read later are equal exactly when it is the same process. A reused
 *   pid has another generation and is never killed.
 * - `findByMarker` returns only processes that provably carry the marker:
 *   in their environment (Linux, macOS) or, on Windows, in the command line
 *   of the job launcher, whose death takes the whole job with it.
 * - "No such process" is only said when the system said so. When it could not
 *   be asked, `inspect` and `findByMarker` throw, so a failed look is never
 *   taken for a process that is gone.
 * - A marker that is not a well-formed run marker finds nothing; pids come
 *   from the system, never from text.
 */
export function createProcessControl(options: ProcessControlOptions): ProcessControl {
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? nodeExec;
  const procFs = options.procFs ?? realProcFs;

  const endProcess =
    options.endProcess ??
    ((pid: number): void => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone, or not ours to end: the remover looks again and reports it.
      }
    });

  const inspect = async (pid: number): Promise<ProcessIdentity | null> => {
    if (!Number.isInteger(pid) || pid <= 1) return null;
    if (platform === "linux") {
      const stat = await procFs.readText(`/proc/${String(pid)}/stat`).catch((error: unknown) => {
        throw new Error(UNREADABLE, { cause: error });
      });
      const ticks = stat === null ? null : startTicksOfStat(stat);
      return ticks === null ? null : { pid, generation: `ticks:${ticks}` };
    }
    if (platform === "win32") {
      const script = windowsInspectScript(pid);
      const result = await exec("powershell.exe", [...POWERSHELL, script], 30_000);
      const value = result.stdout.trim();
      if (result.code === 0 && value === GONE) return null;
      if (result.code !== 0 || !/^\d+$/u.test(value)) throw new Error(UNREADABLE);
      return { pid, generation: `filetime:${value}` };
    }
    const result = await exec("ps", ["-o", "lstart=", "-p", String(pid)], 15_000);
    const value = result.stdout.trim().replace(/\s+/gu, " ");
    // `ps` answers 1 for an id nobody has; null means it did not answer.
    if (result.code === null) throw new Error(UNREADABLE);
    return result.code === 0 && value !== "" ? { pid, generation: `lstart:${value}` } : null;
  };

  const candidates = async (marker: string): Promise<number[]> => {
    if (platform === "linux") {
      const pids = (await procFs.list("/proc")).filter((name) => /^\d+$/u.test(name)).map(Number);
      const carrying = await inGroups(pids, READS_AT_ONCE, async (pid) => {
        const environ = await procFs
          .readText(`/proc/${String(pid)}/environ`)
          .catch((error: unknown) => {
            // The list always holds processes of other accounts, and none of them may be read.
            if (["EACCES", "EPERM"].includes(errorCode(error))) return null;
            throw new Error("the processes of this host could not be read", { cause: error });
          });
        return environ !== null && environHasMarker(environ, marker) ? pid : null;
      });
      return carrying.filter((pid): pid is number => pid !== null);
    }
    const lines =
      platform === "win32"
        ? await exec("powershell.exe", [...POWERSHELL, WINDOWS_LAUNCHERS_SCRIPT], 60_000)
        : await exec("ps", ["-A", "-E", "-ww", "-o", "pid=,command="], 30_000);
    if (lines.code !== 0) throw new Error("the processes of this host could not be listed");
    const needle =
      platform === "win32" ? launcherMarkerToken(marker) : `${RUN_MARKER_ENV}=${marker}`;
    const found: number[] = [];
    for (const line of lines.stdout.split(/\r?\n/u)) {
      const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
      if (match?.[2]?.includes(needle) === true) found.push(Number(match[1]));
    }
    return found;
  };

  const runAs = options.runAs;
  const findMarked = async (
    marker: string,
    directories: readonly string[] = [],
  ): Promise<ProcessIdentity[]> => {
    if (runAs === undefined) {
      const identities = await Promise.all(
        (await candidates(marker)).filter((pid) => pid !== process.pid).map(inspect),
      );
      return identities.filter((identity): identity is ProcessIdentity => identity !== null);
    }
    const workerCgroup = await readFile("/proc/self/cgroup", "utf8").then(
      controlGroupOf,
      () => null,
    );
    const result = await runAs.call("find", marker, directories, workerCgroup);
    if (result.code !== 0) throw new Error("the processes of this host could not be listed");
    const records = result.stdout.split(/\r?\n/u).filter((line) => line !== "");
    const parsed = records.map(parseRunAsProcess);
    const identities = await Promise.all(
      parsed
        .filter(({ pid }) => pid !== process.pid)
        .map(async ({ pid, start }) => {
          const identity = await inspect(pid);
          if (identity === null || identity.generation !== `ticks:${start}`) return null;
          return identity;
        }),
    );
    return identities.filter((identity): identity is ProcessIdentity => identity !== null);
  };

  return {
    inspect,
    findByMarker: async (marker, directories = []) => {
      if (!isRunMarker(marker)) return [];
      return findMarked(marker, directories);
    },
    ...(runAs === undefined
      ? {}
      : {
          reapMarker: async (marker: string, directories = []): Promise<void> => {
            if (!isRunMarker(marker)) return;
            const workerCgroup = await readFile("/proc/self/cgroup", "utf8").then(
              controlGroupOf,
              () => null,
            );
            const result = await runAs.call("reap", marker, directories, workerCgroup);
            if (result.code !== 0) throw new Error("a left-over process could not be ended");
          },
        }),
    killTree: async (pid) => {
      const before = platform === "win32" ? await inspect(pid) : null;
      await options.killer.killTree(pid);
      if (before === null) return;
      // `taskkill /T` leaves the root running when it cannot end one member of the tree. Ending the
      // root closes the job object, which takes the members with it. The id is used again only
      // after another look proved that it is still the same process.
      if ((await inspect(pid))?.generation === before.generation) endProcess(pid);
    },
  };
}
