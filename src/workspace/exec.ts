import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";

import { nativeProgram } from "../util/programPath.js";

/** One child process to run to completion. */
export interface ExecSpec {
  readonly command: string;
  /** An argument array. No shell is involved, so no argument is ever re-parsed. */
  readonly args: readonly string[];
  readonly cwd: string;
  /** The complete child environment. Nothing else is inherited. */
  readonly env: Readonly<Record<string, string>>;
  /** Written to stdin, which is then closed. Bytes are written unchanged. */
  readonly stdin?: string | Uint8Array;
  /** The whole process tree is killed after this long. */
  readonly timeoutMs: number;
  /** Capture stops past this many bytes per stream and the tree is killed. */
  readonly maxOutputBytes: number;
  /** Aborting kills the whole process tree. */
  readonly signal?: AbortSignal;
}

/** How a child ended. `exitCode` is null when it was killed or never started. */
export interface ExecResult {
  readonly exitCode: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  /** True when output passed `maxOutputBytes`; the captured bytes are then incomplete. */
  readonly truncated: boolean;
  /** Set when the process could not be started at all. */
  readonly launchError?: string;
}

/**
 * The process boundary for host-side git. It exists so that nothing in this
 * module calls a child's own `kill` and assumes the tree is gone, and so
 * tests can observe exactly which argument arrays and environments are used.
 * `run` never rejects: every failure is in the result.
 */
export interface Exec {
  run(spec: ExecSpec): Promise<ExecResult>;
}

/**
 * Kills a process and everything it started. Best effort; never throws.
 * `endRoot` ends the one process by its handle, for when `taskkill /T` fails:
 * it leaves the root running when it cannot end one member of the tree.
 */
function killTree(pid: number, endRoot: () => void): void {
  try {
    if (process.platform === "win32") {
      // taskkill walks the tree; a plain kill would leave git's helpers behind.
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", endRoot);
      killer.on("exit", (code) => {
        if (code !== 0) endRoot();
      });
    } else {
      // The child leads its own process group (see `detached` below).
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // Already gone.
  }
}

/** Whether the path is a file this process may start. */
function isProgram(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The result of a child that never ran. */
const notStarted = (how: Partial<ExecResult>): ExecResult => ({
  ...{ exitCode: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
  ...{ timedOut: false, aborted: false, truncated: false, ...how },
});

/**
 * Runs a native executable with `node:child_process`, without a shell.
 * The program is a name on the child's `PATH` or a full path; the working
 * directory, which can be a checkout, is never searched for it.
 * A timeout, an abort or an output overrun kills the whole process tree
 * (a process group on POSIX, `taskkill /T` on Windows).
 */
export class NodeExec implements Exec {
  run(spec: ExecSpec): Promise<ExecResult> {
    return new Promise((resolve) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let timedOut = false;
      let aborted = false;
      let truncated = false;
      let launchError: string | undefined;
      let settled = false;

      if (spec.signal?.aborted === true) {
        resolve(notStarted({ aborted: true }));
        return;
      }
      const program = nativeProgram(spec.command, spec.env, process.platform, {
        isFile: isProgram,
      });
      if (program === null) {
        resolve(notStarted({ launchError: `spawn ${spec.command} ENOENT` }));
        return;
      }

      const child = spawn(program, [...spec.args], {
        cwd: spec.cwd,
        env: { ...spec.env },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
        shell: false,
      });

      const stop = (): void => {
        if (child.pid !== undefined) killTree(child.pid, () => void child.kill("SIGKILL"));
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, spec.timeoutMs);
      const onAbort = (): void => {
        aborted = true;
        stop();
      };
      spec.signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        spec.signal?.removeEventListener("abort", onAbort);
        resolve({
          exitCode: timedOut || aborted || truncated ? null : exitCode,
          stdout: Buffer.concat(out),
          stderr: Buffer.concat(err),
          timedOut,
          aborted,
          truncated,
          ...(launchError === undefined ? {} : { launchError }),
        });
      };

      child.stdout.on("data", (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > spec.maxOutputBytes) {
          truncated = true;
          stop();
          return;
        }
        out.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        errBytes += chunk.length;
        // Stderr is diagnostics only: keep the first part and drop the rest.
        if (errBytes <= spec.maxOutputBytes) err.push(chunk);
      });
      child.on("error", (error) => {
        launchError = error.message;
        finish(null);
      });
      child.on("close", (code) => {
        finish(code);
      });
      // A child that exits before reading its input must not crash the host.
      child.stdin.on("error", () => undefined);
      child.stdin.end(spec.stdin ?? "");
    });
  }
}
