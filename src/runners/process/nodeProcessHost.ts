import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";

import type { Clock, TimerHandle } from "../../core/types.js";
import type { KillReason, ProcessExit, ProcessHost, ProcessNote } from "../types.js";
import type { SpawnSpec, SpawnedProcess } from "../types.js";
import { resolveCommand } from "./command.js";
import type { CommandFs } from "./command.js";
import { RUN_MARKER_ENV, isRunMarker } from "./marker.js";
import {
  controlGroupOf,
  encodeFrame,
  isRunUser,
  parseRunAsProcess,
  shippedLauncherPath,
} from "./runAs.js";
import { startTicksOfStat } from "./processControl.js";
import { callRunAs } from "./runAsCall.js";
import { LineSplitter } from "./lineSplitter.js";
import { DescendantLog, createCwdReader, isInsideDir, sweepCandidates } from "./strays.js";
import { START_SLACK_MS, WINDOWS_START_SLACK_MS } from "./strays.js";
import type { CwdReader } from "./strays.js";
import { createTreeKiller, nodeExec } from "./tree.js";
import type { ProcessRow, TreeKiller } from "./tree.js";
import { noteTree } from "./treeNotes.js";
import { TreeWork } from "./treeWork.js";
import { jobUnavailableLine, wrapInWindowsJob } from "./windowsJob.js";
import type { JobMode } from "./windowsJob.js";

/** The part of the clock the process host uses: "now" and one-shot timers. */
export type ProcessClock = Pick<Clock, "now" | "setTimer">;

/** Options of {@link createNodeProcessHost}. Every field has a real default. */
export interface NodeProcessHostOptions {
  readonly platform?: NodeJS.Platform;
  readonly clock?: ProcessClock;
  readonly killer?: TreeKiller;
  readonly commandFs?: CommandFs;
  /**
   * How long to wait for the output pipes to close after the process exited.
   * A stray descendant can hold them open; the host then stops waiting.
   */
  readonly exitCloseGraceMs?: number;
  /**
   * How often to look at the process table while a child runs, to remember
   * descendants before they can detach. Zero turns the periodic look off (the
   * looks before a kill and after the exit still happen).
   */
  readonly trackIntervalMs?: number;
  /**
   * Work roots whose sub-directories each belong to one job. When a child's
   * working directory, or one of its `ownDirs`, lies strictly inside one of
   * them, every process that started during the run and still has its working
   * directory there is removed when the run ends. Never list a directory that other programs use.
   */
  readonly sweepCwdUnder?: readonly string[];
  readonly cwdReader?: CwdReader;
  /**
   * Windows only: how children are tied to a job object that kills all its
   * members when the run ends.
   * - `required` (the default): a child whose job object cannot be created is
   *   NOT started; the run ends with a launch error. Use this for agent work.
   * - `best-effort`: the child runs anyway and `onJobUnavailable` is called.
   * - `off`: no launcher at all; descendants that detach can survive.
   */
  readonly windowsJob?: JobMode | "off";
  /** Called when the job object could not be created (the child was refused or, in `best-effort` mode, ran without one). */
  readonly onJobUnavailable?: () => void;
  /** Replaces the launcher script. For tests of the refusal path only. */
  readonly windowsJobScript?: string;
  /**
   * The longest a stop waits for a look at the process table before it kills,
   * in milliseconds. The look is what lets a detached descendant be found
   * after its parents are gone, but it must never hold a kill back for long.
   * Zero kills at once. Default: 2000, and zero on Windows, where the job
   * object removes descendants and listing processes is slow.
   */
  readonly lookBeforeKillMs?: number;
  /**
   * How long a killed root may take to report its exit before it is killed
   * again. After {@link KILL_ATTEMPTS} attempts the host stops waiting and the
   * exit says `killFailed`. Default: 10000.
   */
  readonly killConfirmMs?: number;
  /** The host's own environment, for locating Windows itself. Default: `process.env`. */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  /** Replaces run-as control calls for failure-path tests. */
  readonly runAsCall?: typeof callRunAs;
}

/** A {@link ProcessHost} that can also account for what it still has running. */
export interface NodeProcessHost extends ProcessHost {
  /** Root pids of children that have not finished yet. Empty means this host left nothing running. */
  activePids(): readonly number[];
  /** Kills every tree this host started and waits for them; for shutdown. */
  killAll(): Promise<void>;
}

/** How often a root that does not end is killed before the host gives up. */
export const KILL_ATTEMPTS = 3;

/** Output kept for a listener that is not there yet. More than this counts as truncated. */
const EARLY_OUTPUT_BYTES = 16 * 1024 * 1024;

type StopReason = Exclude<KillReason, "none">;

const realClock: ProcessClock = {
  now: () => new Date(),
  setTimer: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(timer) };
  },
};

/** The file system of this machine, for {@link resolveCommand}. */
export const nodeCommandFs: CommandFs = {
  isFile: (file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  },
  readText: (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  },
};

/** Keeps an exit code in the signed 32-bit range (Windows reports some as unsigned), so it fits an integer column. */
function normaliseExitCode(code: number | null): number | null {
  return code !== null && code > 0x7fff_ffff ? code - 0x1_0000_0000 : code;
}

/** The path with symbolic links resolved, so it compares equal to what the system reports. */
function realPath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keeps the first useful explanation when later cleanup also fails. */
export function preserveFirstLaunchError(current: string | undefined, next: string): string {
  return current ?? next;
}

/** Verifies launcher output against current process generations before treating it as leftover work. */
export function currentRunAsIdentities(
  stdout: string,
  inspectStart: (pid: number) => string | null,
): readonly number[] {
  const lines = stdout.split(/\r?\n/u).filter((line) => line !== "");
  const current: number[] = [];
  for (const line of lines) {
    const record = parseRunAsProcess(line);
    const start = inspectStart(record.pid);
    if (start === record.start) current.push(record.pid);
  }
  return current;
}

function workerCgroup(): string | null {
  try {
    return controlGroupOf(readFileSync("/proc/self/cgroup", "utf8"));
  } catch {
    return null;
  }
}

/** Whether what the launcher found is gone by now. An answer that cannot be read proves nothing. */
function nothingLeft(stdout: string): boolean {
  const startOf = (pid: number): string | null => {
    try {
      return startTicksOfStat(readFileSync(`/proc/${String(pid)}/stat`, "utf8"));
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
  };
  try {
    return currentRunAsIdentities(stdout, startOf).length === 0;
  } catch {
    return false;
  }
}

/** The launch error of a child that was not started because Windows would not give it a job object. */
export const JOB_REFUSED_ERROR =
  "the Windows job object could not be created; the command was not started";

/** A process that never ran: nothing to listen to, nothing to kill. */
function neverStarted(exit: Partial<ProcessExit>): SpawnedProcess {
  const result: ProcessExit = {
    exitCode: null,
    durationMs: 0,
    timedOut: false,
    idleKilled: false,
    postFinalKilled: false,
    aborted: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    killReason: exit.aborted === true ? "aborted" : "none",
    ...exit,
  };
  return {
    pid: undefined,
    onStdoutLine: () => undefined,
    onStderrLine: () => undefined,
    markFinal: () => undefined,
    kill: () => Promise.resolve(),
    exited: Promise.resolve(result),
  };
}

/**
 * The real process boundary, on `node:child_process`.
 *
 * Invariants it protects:
 * - No shell command line is built from caller text; arguments stay an array.
 * - The child gets exactly `spec.env`; nothing is inherited from the host.
 * - Every way of stopping (wall clock, idle, silence after the final answer,
 *   abort, an explicit `kill`) removes the whole tree, not one process, and
 *   exactly one reason is recorded.
 * - Nothing a run started outlives it: the rest of the process group is
 *   removed when the root exits, descendants are remembered while their
 *   parent chain is intact and removed even after they detached, and inside
 *   a per-job work root anything still working in the job's directory goes.
 * - Output printed before the first listener is kept and given to it.
 * - `exited` always resolves: also when a stray holds the output pipes open,
 *   and also when the root cannot be killed, which it then says.
 */
export function createNodeProcessHost(options: NodeProcessHostOptions = {}): NodeProcessHost {
  const platform = options.platform ?? process.platform;
  const clock = options.clock ?? realClock;
  const killer = options.killer ?? createTreeKiller({ platform });
  const commandFs = options.commandFs ?? nodeCommandFs;
  const exitCloseGraceMs = options.exitCloseGraceMs ?? 5_000;
  const trackIntervalMs = options.trackIntervalMs ?? (platform === "win32" ? 30_000 : 10_000);
  // Null on Windows: there is no sweep by working directory there.
  const cwdReader = options.cwdReader ?? createCwdReader(platform, nodeExec);
  const sweepRoots = (options.sweepCwdUnder ?? []).map(realPath);
  const jobMode: JobMode | "off" =
    platform === "win32" ? (options.windowsJob ?? "required") : "off";
  const useJob = jobMode !== "off";
  const lookBeforeKillMs = options.lookBeforeKillMs ?? (platform === "win32" ? 0 : 2_000);
  const killConfirmMs = options.killConfirmMs ?? 10_000;
  const hostEnv = options.hostEnv ?? process.env;
  const runAsCall = options.runAsCall ?? callRunAs;

  /** Processes started during the run whose working directory is still inside one of the job's own. */
  async function cwdStrays(
    rows: readonly ProcessRow[],
    { cwd, ownDirs = [] }: Pick<SpawnSpec, "cwd" | "ownDirs">,
    startedAt: number,
  ): Promise<number[]> {
    const jobDirs = [cwd, ...ownDirs]
      .map(realPath)
      .filter((jobDir) =>
        sweepRoots.some(
          (root) => isInsideDir(root, jobDir, platform) && !isInsideDir(jobDir, root, platform),
        ),
      );
    if (jobDirs.length === 0 || cwdReader === null) return [];
    const found = await cwdReader(sweepCandidates(rows, startedAt, process.pid));
    return [...found]
      .filter(([, dir]) => jobDirs.some((jobDir) => isInsideDir(jobDir, dir, platform)))
      .map(([pid]) => pid);
  }
  const active = new Map<number, SpawnedProcess>();

  function spawn(spec: SpawnSpec): SpawnedProcess {
    if (spec.signal?.aborted === true) return neverStarted({ aborted: true });
    const resolved = resolveCommand(
      { command: spec.command, args: spec.args, cwd: spec.cwd, env: spec.env, platform },
      commandFs,
    );
    if (!resolved.ok) return neverStarted({ launchError: resolved.error });
    const jobNonce = randomUUID();
    const jobNotice = jobUnavailableLine(jobNonce);
    let start = {
      file: resolved.file,
      args: resolved.args,
      verbatim: resolved.verbatim,
      env: spec.env,
    };
    if (useJob) {
      // The launcher would hide a missing command behind its own exit code; report it as a launch error here.
      const known = resolved.via !== "direct" || commandFs.isFile(resolved.file);
      if (!known) return neverStarted({ launchError: `spawn ${spec.command} ENOENT` });
      start = wrapInWindowsJob(start, hostEnv, {
        nonce: jobNonce,
        mode: jobMode,
        ...(options.windowsJobScript === undefined ? {} : { script: options.windowsJobScript }),
      });
    }

    const startedAt = clock.now().getTime();
    let child: ChildProcess;
    let runAsNonce: string | undefined;
    // Under another user the control pipe, not a signal, ends the tree: sudo is not signalable.
    let heldStdin = false;
    try {
      if (spec.runAs !== undefined) {
        if (platform !== "linux") {
          return neverStarted({ launchError: "workspace.run_as works on Linux only" });
        }
        if (!isRunUser(spec.runAs.user)) {
          return neverStarted({
            launchError: "workspace.run_as.user is not a usable account name",
          });
        }
        const marker = spec.env[RUN_MARKER_ENV] ?? "";
        if (!isRunMarker(marker)) return neverStarted({ launchError: "the run has no marker" });
        const nodePath = spec.runAs.node ?? process.execPath;
        const launcher = spec.runAs.launcher ?? shippedLauncherPath();
        runAsNonce = randomUUID();
        child = nodeSpawn(
          spec.runAs.sudo ?? "sudo",
          ["-n", "-u", spec.runAs.user, "--", nodePath, launcher],
          {
            cwd: "/",
            env: { PATH: "/usr/bin:/bin", LANG: "C" },
            stdio: ["pipe", "pipe", "pipe"],
            detached: false,
            windowsHide: true,
          },
        );
        heldStdin = true;
        child.stdin?.on("error", () => undefined);
        child.stdin?.write(
          encodeFrame({
            op: "run",
            command: start.file,
            args: [...start.args],
            cwd: spec.cwd,
            directories: [spec.cwd, ...(spec.ownDirs ?? [])],
            env: Object.entries(start.env),
            ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }),
            marker,
            nonce: runAsNonce,
          }),
        );
      } else {
        child = nodeSpawn(start.file, [...start.args], {
          cwd: spec.cwd,
          env: { ...start.env },
          stdio: ["pipe", "pipe", "pipe"],
          // POSIX: the child leads its own process group, which is what a tree kill signals.
          detached: platform !== "win32",
          windowsHide: true,
          windowsVerbatimArguments: start.verbatim,
        });
      }
    } catch (error) {
      return neverStarted({ launchError: describe(error) });
    }

    const limits = spec.limits ?? {};
    const stdoutListeners: ((line: string) => void)[] = [];
    const stderrListeners: ((line: string) => void)[] = [];
    // What a child prints before the first listener is there. The caller may wait between the spawn
    // and the first listener (it records the pid first), and those lines must not be lost.
    const early = new Map<((line: string) => void)[], string[]>([
      [stdoutListeners, []],
      [stderrListeners, []],
    ]);
    const deliver = (listeners: ((line: string) => void)[], line: string): void => {
      if (listeners.length === 0) {
        early.get(listeners)?.push(line);
        return;
      }
      for (const listener of listeners) {
        try {
          listener(line);
        } catch {
          // A listener's failure must not take the host down; the listener owns its errors.
        }
      }
    };
    const listen = (listeners: ((line: string) => void)[], add: (line: string) => void): void => {
      listeners.push(add);
      const waiting = early.get(listeners) ?? [];
      early.delete(listeners);
      for (const line of waiting) deliver(listeners, line);
    };
    /** True when a stream nobody listens to yet has printed more than is kept for a late listener. */
    const overEarlyLimit = (listeners: readonly unknown[], bytes: number): boolean =>
      listeners.length === 0 && bytes > EARLY_OUTPUT_BYTES;
    const stdoutLines = new LineSplitter((line) => deliver(stdoutListeners, line));
    const stderrLines = new LineSplitter((line) => {
      // The launcher's own notice is the host's business, not the child's output. It carries
      // this run's nonce, which the child never sees, so a child cannot fake it.
      if (!useJob || line !== jobNotice) {
        if (spec.runAs !== undefined && runAsNonce !== undefined) {
          if (line === `hail launcher:${runAsNonce}: started`) {
            runAsStarted = true;
            return;
          }
          if (line.startsWith(`hail launcher:${runAsNonce}: could not start `)) {
            launchError = line.slice(`hail launcher:${runAsNonce}: `.length);
            return;
          }
          if (line.startsWith(`hail launcher:${runAsNonce}: `)) {
            // Anything else it says is for the log, without the nonce.
            deliver(stderrListeners, line.replace(`:${runAsNonce}`, ""));
            return;
          }
        }
        deliver(stderrListeners, line);
        return;
      }
      if (jobMode === "required") launchError = JOB_REFUSED_ERROR;
      options.onJobUnavailable?.();
    });

    let reason: StopReason | null = null;
    let exitSeen = false;
    let endedAt: number | null = null;
    let settled = false;
    let exitCode: number | null = null;
    let launchError: string | undefined;
    let runAsStarted = spec.runAs === undefined;
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrBytes = 0;
    let stderrTruncated = false;
    let lastOutputAt = startedAt;
    let finalArmed = false;
    let killing: Promise<unknown> | null = null;
    let killFailed = false;
    /** Set as soon as the tree is signalled: a later look no longer shows what it was doing. */
    let signalled = false;
    let processes: readonly ProcessNote[] = [];
    const timers = new Set<TimerHandle>();
    let resolveExited: (exit: ProcessExit) => void = () => undefined;
    const exited = new Promise<ProcessExit>((resolve) => {
      resolveExited = resolve;
    });

    const later = (fn: () => void, ms: number): void => {
      const handle = clock.setTimer(() => {
        timers.delete(handle);
        fn();
      }, ms);
      timers.add(handle);
    };

    const slackMs = platform === "win32" ? WINDOWS_START_SLACK_MS : START_SLACK_MS;
    const descendants =
      child.pid === undefined ? null : new DescendantLog(child.pid, startedAt, slackMs);
    const work = new TreeWork();
    const look = async (): Promise<ProcessRow[] | null> => {
      // Read before the listing: a table asked for while the root ran may still show the root.
      const ended = endedAt;
      const rows = await killer.list().catch(() => null);
      if (rows !== null) descendants?.observe(rows, ended);
      const live = new Set(rows === null ? [] : descendants?.survivors(rows));
      const children = rows?.filter((row) => live.has(row.pid)) ?? null;
      if (rows !== null && child.pid !== undefined && !signalled && !exitSeen) {
        processes = noteTree(rows, child.pid, live);
      }
      if (work.observe(children, clock.now().getTime()) && !settled) spec.onWork?.();
      return rows;
    };

    const stop = (why: StopReason): void => {
      const pid = child.pid;
      if (exitSeen || settled || pid === undefined) return;
      reason ??= why;
      if (heldStdin) child.stdin?.end();
      // A look first helps: once the tree is signalled, a detached descendant has no parent left
      // to betray it. But the kill never waits for it beyond the bound, and not at all at zero.
      const looked =
        lookBeforeKillMs <= 0
          ? Promise.resolve()
          : Promise.race([
              look().then(() => undefined),
              new Promise<void>((resolve) => later(resolve, lookBeforeKillMs)),
            ]);
      // Checked again after the look: a root that ended meanwhile has given its pid away.
      if (killing !== null) return;
      killing = looked
        .then(() => {
          signalled = true;
          return exitSeen ? false : killer.killTree(pid);
        })
        .catch(() => false);
      void killing.then(() => confirmKill(1));
    };

    /** A kill can fail. The root is killed again, by its handle so never a stranger, and then given up. */
    const confirmKill = (attempts: number): void => {
      if (exitSeen || settled) return;
      later(() => {
        if (exitSeen || settled) return;
        if (attempts >= KILL_ATTEMPTS) {
          killFailed = true;
          settle();
          return;
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // A child running as root (sudo) cannot be signalled. The control pipe is what ends it.
        }
        confirmKill(attempts + 1);
      }, killConfirmMs);
    };

    const track = (): void => {
      if (exitSeen || settled || killing !== null) return;
      void look().then(() => later(track, trackIntervalMs));
    };

    /** Fires `why` once the child has been silent for `ms`, measured from `since()`. */
    const watchSilence = (ms: number, since: () => number, why: StopReason): void => {
      const check = (): void => {
        const quiet = clock.now().getTime() - since();
        if (quiet >= ms) stop(why);
        else later(check, ms - quiet);
      };
      later(check, ms);
    };

    const onAbort = (): void => stop("aborted");

    const settle = (): void => {
      if (settled) return;
      if (
        spec.runAs !== undefined &&
        !runAsStarted &&
        reason === null &&
        launchError === undefined
      ) {
        launchError =
          "workspace.run_as did not start the program; check the sudo rule with sudo -n -l as the agent user";
      }
      settled = true;
      for (const handle of timers) handle.cancel();
      timers.clear();
      spec.signal?.removeEventListener("abort", onAbort);
      if (!stdoutTruncated) stdoutLines.flush();
      if (!stderrTruncated) stderrLines.flush();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (child.pid !== undefined && !killFailed) active.delete(child.pid);
      resolveExited({
        // A refused launch ran nothing; the launcher's own exit code is not the command's.
        exitCode: launchError === undefined ? exitCode : null,
        durationMs: clock.now().getTime() - startedAt,
        timedOut: reason === "timeout",
        idleKilled: reason === "idle",
        postFinalKilled: reason === "post-final",
        aborted: reason === "aborted",
        stdoutTruncated,
        stderrTruncated,
        killReason: reason ?? "none",
        ...(reason === "idle" || reason === "post-final" ? { processes } : {}),
        ...(launchError === undefined ? {} : { launchError }),
        ...(killFailed ? { killFailed } : {}),
      });
    };

    child.on("error", (error) => {
      // Before a pid exists this is a failed launch; afterwards the exit event still follows.
      if (child.pid !== undefined) return;
      launchError = describe(error);
      settle();
    });

    // Settling needs both: the leftovers are gone, and the pipes closed (or the grace ran out).
    let cleaned = false;
    let closed = false;
    child.on("exit", (code) => {
      if (heldStdin) child.stdin?.end();
      exitSeen = true;
      endedAt = clock.now().getTime();
      exitCode = normaliseExitCode(code);
      // One that was given up on may still end later.
      if (child.pid !== undefined && killFailed) active.delete(child.pid);
      const pid = child.pid;
      const cleanup = async (): Promise<void> => {
        if (killing !== null) await killing;
        if (pid === undefined) return;
        if (
          spec.runAs !== undefined &&
          !runAsStarted &&
          reason === null &&
          launchError === undefined
        ) {
          launchError =
            "workspace.run_as did not start the program; check the sudo rule with sudo -n -l as the agent user";
        }
        const directories: readonly string[] = [spec.cwd, ...(spec.ownDirs ?? [])];
        if (spec.runAs === undefined) await killer.killGroup(pid);
        const rows = await look();
        if (spec.runAs !== undefined) {
          // The same launcher that started the run: the sudo rule names exactly that one.
          const { user, node, launcher, sudo } = spec.runAs;
          const target = {
            user,
            ...(node === undefined ? {} : { nodePath: node }),
            ...(launcher === undefined ? {} : { launcherPath: launcher }),
            ...(sudo === undefined ? {} : { sudo }),
          };
          const reaped = await runAsCall({
            ...target,
            frame: {
              op: "reap",
              marker: spec.env[RUN_MARKER_ENV] ?? "",
              directories,
              workerCgroup: workerCgroup(),
            },
            timeoutMs: 180_000,
          }).catch(() => null);
          const found = await runAsCall({
            ...target,
            frame: {
              op: "find",
              marker: spec.env[RUN_MARKER_ENV] ?? "",
              directories,
              workerCgroup: workerCgroup(),
            },
            timeoutMs: 30_000,
          }).catch(() => null);
          if (reaped?.code !== 0 || found?.code !== 0 || !nothingLeft(found.stdout)) {
            killFailed = true;
          }
          const opened = await runAsCall({
            ...target,
            frame: { op: "open", directories },
            timeoutMs: 180_000,
          });
          if (opened.code !== 0) {
            launchError = preserveFirstLaunchError(
              launchError,
              `workspace.run_as could not repair directory permissions under ${directories.join(", ")}; check systemd RestrictSUIDSGID and the run_as drop-in`,
            );
            killFailed = true;
          }
        } else if (rows !== null && descendants !== null) {
          const strays = new Set(descendants.survivors(rows));
          for (const stray of await cwdStrays(rows, spec, startedAt)) strays.add(stray);
          await killer.killPids([...strays]);
        }
      };
      void cleanup()
        .catch((error: unknown) => {
          if (spec.runAs !== undefined) {
            launchError = preserveFirstLaunchError(
              launchError,
              `workspace.run_as cleanup failed for ${spec.cwd}: ${describe(error)}`,
            );
            killFailed = true;
          }
        })
        .then(() => {
          cleaned = true;
          // A stray that survived everything can hold the pipes open; it must not block the run.
          if (closed) settle();
          else later(settle, exitCloseGraceMs);
        });
    });
    child.on("close", () => {
      closed = true;
      if (cleaned) settle();
    });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      lastOutputAt = clock.now().getTime();
      if (settled || stdoutTruncated) return;
      stdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (
        (limits.maxStdoutBytes !== undefined && stdoutBytes > limits.maxStdoutBytes) ||
        overEarlyLimit(stdoutListeners, stdoutBytes)
      ) {
        stdoutTruncated = true;
        return;
      }
      stdoutLines.push(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      lastOutputAt = clock.now().getTime();
      if (settled || stderrTruncated) return;
      stderrBytes += Buffer.byteLength(chunk, "utf8");
      if (
        (limits.maxStderrBytes !== undefined && stderrBytes > limits.maxStderrBytes) ||
        overEarlyLimit(stderrListeners, stderrBytes)
      ) {
        stderrTruncated = true;
        return;
      }
      stderrLines.push(chunk);
    });

    // A child that exits without reading its input must not crash the host with a broken pipe.
    // A run_as child keeps the pipe open: its close is the request to end the tree.
    if (!heldStdin) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(spec.stdin ?? "");
    }

    if (child.pid !== undefined) {
      if (limits.wallClockMs !== undefined) later(() => stop("timeout"), limits.wallClockMs);
      const { idleMs } = limits;
      if (idleMs !== undefined) {
        const since = (): number =>
          work.silentSince(lastOutputAt, spec.openCallSince?.() ?? null, idleMs);
        watchSilence(idleMs, since, "idle");
      }
      if (trackIntervalMs > 0) later(track, trackIntervalMs);
      spec.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const handle: SpawnedProcess = {
      pid: child.pid,
      onStdoutLine: (listener) => listen(stdoutListeners, listener),
      onStderrLine: (listener) => listen(stderrListeners, listener),
      markFinal: () => {
        if (finalArmed || limits.postFinalMs === undefined) return;
        finalArmed = true;
        const armedAt = clock.now().getTime();
        watchSilence(limits.postFinalMs, () => Math.max(lastOutputAt, armedAt), "post-final");
      },
      kill: async () => {
        stop("aborted");
        await exited;
      },
      exited,
    };
    if (child.pid !== undefined) active.set(child.pid, handle);
    return handle;
  }

  return {
    spawn,
    killTree: (pid) => killer.killTree(pid),
    isAlive: (pid) => killer.isAlive(pid),
    activePids: () => [...active.keys()],
    killAll: async () => {
      await Promise.all([...active.values()].map((child) => child.kill()));
    },
  };
}
