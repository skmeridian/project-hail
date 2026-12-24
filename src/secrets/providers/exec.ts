import { Secret } from "../secret.js";
import { SecretError } from "../types.js";
import type { ProvidedSecret, SecretDeclaration, SecretProvider, SecretRequest } from "../types.js";
import { readEnv } from "./env.js";
import type { EnvSource } from "./env.js";

/** How long a secret command may run when its declaration sets no timeout. */
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;

/** Output beyond this is refused rather than truncated into a wrong secret. */
export const MAX_EXEC_OUTPUT_BYTES = 65_536;

/**
 * Variables a secret command inherits without being asked: enough to find
 * programs and a home directory on every supported host, and nothing that is
 * itself a credential. Anything else must be named in `pass_env`.
 */
export const EXEC_BASE_ENV: readonly string[] = [
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
];

/** One command to run for a secret. */
export interface SecretExecSpec {
  readonly command: string;
  /** An argument array; the runner must never join it into a shell command line. */
  readonly args: readonly string[];
  /** The complete child environment. Nothing else is inherited. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

/** How the command ended. */
export interface SecretExecResult {
  /** Null when the process was killed or never started. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly timedOut: boolean;
  /** True when the output exceeded `maxOutputBytes`. */
  readonly outputTooLarge: boolean;
  /** True when the program could not be started (not found, not executable). */
  readonly launchFailed: boolean;
}

/**
 * The process boundary of the exec provider. Implementations start the
 * program directly (no shell), give it exactly `env`, discard stderr, enforce
 * the timeout and never reject: every failure is described in the result.
 */
export interface SecretExecRunner {
  run(spec: SecretExecSpec): Promise<SecretExecResult>;
}

/** The label after `exec:`, shown in reports in place of the command. */
function label(declaration: SecretDeclaration): string {
  return declaration.locator.trim() === ""
    ? "exec:(command)"
    : `exec:${declaration.locator.trim()}`;
}

/**
 * `exec:<label>` with a `command` array — a secret printed by an
 * operator-configured program, which covers any vault client or password
 * manager that has a command line.
 *
 * Invariants: the program is started from an argument array, never through a
 * shell; it receives an allowlisted environment (the base list plus the
 * declaration's `pass_env`); only stdout is used and one trailing line ending
 * is removed; neither stdout nor stderr nor the arguments ever appear in an
 * error or a report, because any of them may contain the secret.
 */
export function createExecProvider(runner: SecretExecRunner, env: EnvSource): SecretProvider {
  return {
    scheme: "exec",
    experimental: false,
    describe: label,
    async resolve(request: SecretRequest): Promise<ProvidedSecret> {
      const { declaration } = request;
      const { name } = declaration;
      const [command, ...args] = declaration.command ?? [];
      if (command === undefined || command === "") {
        throw new SecretError(
          "invalid",
          `secret '${name}': an exec source needs a command array`,
          name,
        );
      }
      const childEnv: Record<string, string> = {};
      for (const variable of [...EXEC_BASE_ENV, ...(declaration.passEnv ?? [])]) {
        const value = readEnv(env, variable);
        if (value !== undefined) childEnv[variable] = value;
      }
      const result = await runner.run({
        command,
        args,
        env: childEnv,
        timeoutMs: declaration.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
        maxOutputBytes: MAX_EXEC_OUTPUT_BYTES,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      if (result.launchFailed) {
        throw new SecretError(
          "invalid",
          `secret '${name}': the command could not be started`,
          name,
        );
      }
      if (result.timedOut) {
        throw new SecretError("unavailable", `secret '${name}': the command timed out`, name);
      }
      if (result.outputTooLarge) {
        throw new SecretError(
          "invalid",
          `secret '${name}': the command printed too much output`,
          name,
        );
      }
      if (result.exitCode !== 0) {
        const how =
          result.exitCode === null ? "was killed" : `exited with code ${String(result.exitCode)}`;
        throw new SecretError("unavailable", `secret '${name}': the command ${how}`, name);
      }
      const value = result.stdout.replace(/\r?\n$/u, "");
      if (value === "") {
        throw new SecretError("not-found", `secret '${name}': the command printed nothing`, name);
      }
      return { secret: new Secret(value) };
    },
  };
}
