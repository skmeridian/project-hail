/** Starts the shipped launcher through sudo. The frame goes to stdin, never onto the command line. */
import { spawn } from "node:child_process";

import { encodeFrame, shippedLauncherPath, sudoArgv } from "./runAs.js";
import type { RunAsFrame } from "./runAs.js";

export async function callRunAs(input: {
  readonly user: string;
  readonly frame: RunAsFrame;
  readonly nodePath?: string;
  readonly launcherPath?: string;
  readonly sudo?: string;
  readonly timeoutMs?: number;
}): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}> {
  const argv = sudoArgv(
    input.user,
    input.nodePath ?? process.execPath,
    input.launcherPath ?? shippedLauncherPath(),
    input.sudo ?? "sudo",
  );
  const [file, ...args] = argv;
  if (file === undefined)
    return { code: null, stdout: "", stderr: "sudo is not configured", timedOut: false };
  const child = spawn(file, [...args], {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  child.stdin?.on("error", () => undefined);
  // For a run the open pipe says that the caller lives: closing it ends the run.
  if (input.frame.op === "run") child.stdin?.write(encodeFrame(input.frame));
  else child.stdin?.end(encodeFrame(input.frame));
  let timedOut = false;
  let resolveExit: ((code: number | null) => void) | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (!child.kill("SIGKILL")) child.stdin?.destroy();
    } catch {
      // The child may be root. Closing the pipe is what the launcher obeys.
      child.stdin?.destroy();
    }
    resolveExit?.(null);
  }, input.timeoutMs ?? 30_000);
  const code = await new Promise<number | null>((resolve) => {
    resolveExit = resolve;
    child.on("error", () => resolve(null));
    child.on("exit", (exit) => resolve(exit));
  });
  clearTimeout(timer);
  child.stdin?.destroy();
  const text = (parts: readonly Buffer[]): string =>
    Buffer.concat(parts).subarray(0, 65_536).toString("utf8");
  return { code, stdout: text(stdout), stderr: text(stderr), timedOut };
}
