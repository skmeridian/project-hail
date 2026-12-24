import { execFile } from "node:child_process";
import { open } from "node:fs/promises";

import type { SecretExecResult, SecretExecRunner, SecretExecSpec } from "./providers/exec.js";
import type { SecretFileReader } from "./providers/file.js";

/**
 * The real file reader. It reads through one file handle and stops one byte
 * past the limit, so an oversized file is detected without being loaded.
 */
export const nodeSecretFileReader: SecretFileReader = {
  async read(path: string, maxBytes: number): Promise<{ text: string; tooLarge: boolean }> {
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.alloc(maxBytes + 1);
      let filled = 0;
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, null);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled > maxBytes) return { text: "", tooLarge: true };
      return { text: buffer.subarray(0, filled).toString("utf8"), tooLarge: false };
    } finally {
      await handle.close();
    }
  },
};

/**
 * The real command runner. It starts the program directly with an argument
 * array and exactly the given environment, hides the console window on
 * Windows, discards stderr and never rejects.
 *
 * No shell is involved, so on Windows the command must be a real executable;
 * to run a `.cmd` or `.bat` script, name the interpreter as the command and
 * the script as an argument.
 */
export const nodeSecretExecRunner: SecretExecRunner = {
  run(spec: SecretExecSpec): Promise<SecretExecResult> {
    return new Promise((resolve) => {
      const child = execFile(
        spec.command,
        [...spec.args],
        {
          env: { ...spec.env },
          shell: false,
          windowsHide: true,
          timeout: spec.timeoutMs,
          maxBuffer: spec.maxOutputBytes,
          encoding: "utf8",
          ...(spec.signal === undefined ? {} : { signal: spec.signal }),
        },
        (error, stdout) => {
          if (error === null) {
            resolve({
              exitCode: 0,
              stdout,
              timedOut: false,
              outputTooLarge: false,
              launchFailed: false,
            });
            return;
          }
          const code: unknown = error.code;
          const outputTooLarge = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          const launchFailed = child.pid === undefined;
          resolve({
            exitCode: typeof code === "number" ? code : null,
            stdout: "",
            timedOut: !outputTooLarge && !launchFailed && error.killed === true,
            outputTooLarge,
            launchFailed,
          });
        },
      );
      // The secret program gets no input; a program waiting on stdin ends at once instead of hanging.
      child.stdin?.end();
    });
  },
};
