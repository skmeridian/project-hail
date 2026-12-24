// A real, deliberately small ProcessHost for the supervisor's end-to-end
// tests, plus a real clock. It starts single Node processes with no children
// of their own, so killing the process is killing the tree. The production
// process host (shims, tree kill, watchdogs) lives in src/runners/process.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import type { Clock, TimerHandle } from "../../src/core/types.js";
import type {
  ProcessExit,
  ProcessHost,
  SpawnSpec,
  SpawnedProcess,
} from "../../src/runners/types.js";
import { exitOf } from "./fakeProcessHost.js";

interface Tracked {
  readonly process: SpawnedProcess;
  readonly state: { done: boolean };
}

/** Starts real child processes and can prove none is left. */
export class ChildHost implements ProcessHost {
  private readonly children: Tracked[] = [];

  spawn(spec: SpawnSpec): SpawnedProcess {
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: { ...spec.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const started = Date.now();
    // Always read both pipes, so the child never blocks on output and its end is seen.
    const stdout = createInterface({ input: child.stdout });
    const stderr = createInterface({ input: child.stderr });
    const state = { done: false };
    const exited = new Promise<ProcessExit>((resolve) => {
      child.once("error", (err) => {
        state.done = true;
        resolve(exitOf(null, err.message));
      });
      child.once("close", (code) => {
        state.done = true;
        resolve({ ...exitOf(code), durationMs: Date.now() - started });
      });
    });
    const tracked: Tracked = {
      state,
      process: {
        pid: child.pid,
        onStdoutLine: (listener) => {
          stdout.on("line", listener);
        },
        onStderrLine: (listener) => {
          stderr.on("line", listener);
        },
        markFinal: () => undefined,
        kill: async () => {
          if (!state.done) child.kill("SIGKILL");
          await exited;
        },
        exited,
      },
    };
    this.children.push(tracked);
    return tracked.process;
  }

  async killTree(pid: number): Promise<boolean> {
    const found = this.children.find((entry) => entry.process.pid === pid && !entry.state.done);
    if (found === undefined) return false;
    await found.process.kill();
    return true;
  }

  isAlive(pid: number): boolean {
    return this.children.some((entry) => entry.process.pid === pid && !entry.state.done);
  }

  /** How many started processes have not ended yet. */
  running(): number {
    return this.children.filter((entry) => !entry.state.done).length;
  }

  /** Kills everything still running and waits until it is gone. */
  async killAll(): Promise<void> {
    await Promise.all(this.children.map((entry) => entry.process.kill()));
  }
}

/** The real clock, for tests that involve real processes. */
export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new Error("aborted"));
        return;
      }
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    }),
  setTimer(fn, ms): TimerHandle {
    const timer = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(timer) };
  },
};
