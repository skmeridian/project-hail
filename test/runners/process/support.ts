import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { SpawnSpec, SpawnedProcess } from "../../../src/runners/types.js";

/** The tiny child script every real-process test starts. */
export const CHILD_SCRIPT = fileURLToPath(new URL("./fixtures/child.mjs", import.meta.url));

/** The smallest environment a child needs to start on any platform. Nothing else is passed. */
export function minimalEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "Path", "SystemRoot", "ComSpec", "PATHEXT"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}

/** A spawn spec for the child script in the given mode. */
export function childSpec(mode: string, overrides: Partial<SpawnSpec> = {}): SpawnSpec {
  return {
    command: process.execPath,
    args: [CHILD_SCRIPT, mode],
    cwd: os.tmpdir(),
    env: minimalEnv(),
    ...overrides,
  };
}

/** Collects a child's lines and lets a test wait for one. */
export function watch(child: SpawnedProcess): {
  readonly stdout: string[];
  readonly stderr: string[];
  line(pattern: RegExp): Promise<RegExpExecArray>;
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const waiters: { pattern: RegExp; resolve: (match: RegExpExecArray) => void }[] = [];
  child.onStdoutLine((line) => {
    stdout.push(line);
    for (const waiter of [...waiters]) {
      const match = waiter.pattern.exec(line);
      if (match === null) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(match);
    }
  });
  child.onStderrLine((line) => stderr.push(line));
  return {
    stdout,
    stderr,
    line: (pattern) =>
      new Promise((resolve, reject) => {
        for (const line of stdout) {
          const match = pattern.exec(line);
          if (match !== null) {
            resolve(match);
            return;
          }
        }
        waiters.push({ pattern, resolve });
        void child.exited.then(() => {
          // Lines are flushed before `exited` resolves, so a still-waiting pattern never came.
          if (waiters.some((waiter) => waiter.resolve === resolve)) {
            reject(new Error(`the child ended without printing ${String(pattern)}`));
          }
        });
      }),
  };
}

/** Fails unless every pid is gone within a few seconds. The proof that a test left nothing running. */
export async function assertAllGone(
  isAlive: (pid: number) => boolean,
  pids: readonly number[],
): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const alive = pids.filter((pid) => isAlive(pid));
    if (alive.length === 0) return;
    if (Date.now() > deadline) {
      for (const pid of alive) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      assert.fail(`processes survived the test: ${alive.join(", ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A temporary directory for one test file, with its remover. */
export function tempDir(prefix: string): { readonly dir: string; remove(): void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}
