import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { START_SLACK_MS, WINDOWS_START_SLACK_MS } from "../../../src/runners/process/strays.js";
import { createTreeKiller } from "../../../src/runners/process/tree.js";
import type { ProcessRow } from "../../../src/runners/process/tree.js";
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

/** When each pid was noted, which is after its process started. */
const notedAt = new Map<number, number>();

/** Notes a pid a test just learned, so that a later process with the same number can be told apart. */
export function noteStarted(pid: number): number {
  notedAt.set(pid, Date.now());
  return pid;
}

/** The noted pids whose process is still the noted one. A process that started after the note is another one. */
export function stillTheirs(
  pids: readonly number[],
  rows: readonly ProcessRow[] | null,
  slackMs: number,
): number[] {
  return pids.filter((pid) => {
    const noted = notedAt.get(pid);
    const started = rows?.find((row) => row.pid === pid)?.startedAtMs;
    return noted === undefined || started == null || started <= noted + slackMs;
  });
}

/**
 * Fails unless every pid is gone within a few seconds. The proof that a test
 * left nothing running. A pid that was given to another process meanwhile is
 * not a survivor, and that process is never killed.
 */
export async function assertAllGone(
  isAlive: (pid: number) => boolean,
  pids: readonly number[],
): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const alive = pids.filter((pid) => isAlive(pid));
    if (alive.length === 0) return;
    if (Date.now() > deadline) {
      const slack = process.platform === "win32" ? WINDOWS_START_SLACK_MS : START_SLACK_MS;
      const rows = await createTreeKiller().list();
      const listed = new Set(rows?.map((row) => row.pid) ?? alive);
      const survivors = stillTheirs(
        alive.filter((pid) => listed.has(pid)),
        rows,
        slack,
      );
      if (survivors.length === 0) return;
      for (const pid of survivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      assert.fail(`processes survived the test: ${survivors.join(", ")}`);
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
