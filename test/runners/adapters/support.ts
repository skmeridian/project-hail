import { BUNDLED_ADAPTERS } from "../../../src/runners/adapters/index.js";
import { createCliRunner } from "../../../src/runners/spec/runner.js";
import type {
  AgentEvent,
  AgentRunner,
  ExitInfo,
  RunnerAuth,
  RunRequest,
} from "../../../src/runners/types.js";

/** Builds a runner from a bundled adapter. */
export function bundled(name: string): AgentRunner {
  return createCliRunner(BUNDLED_ADAPTERS[name], { id: name });
}

export function request(overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    runId: "run-1",
    threadKey: "octo-org/widgets#7",
    role: "review",
    profile: "read-only",
    cwd: "workspace",
    prompt: "Review the quoted diff.",
    auth: { mode: "subscription" },
    timeoutMs: 60_000,
    scratchDir: "scratch",
    ...overrides,
  };
}

export const withKey = (name: string): RunnerAuth => ({ mode: "api-key", apiKeyEnv: [name] });

export function exit(
  overrides: Partial<ExitInfo> = {},
  files: Record<string, string> = {},
): ExitInfo {
  return {
    exitCode: 1,
    stdout: "",
    stderr: "",
    durationMs: 10,
    timedOut: false,
    idleKilled: false,
    postFinalKilled: false,
    readFile: (path) => files[path] ?? null,
    ...overrides,
  };
}

/** Feeds a recorded stdout through a fresh parser, with CRLF endings to prove both are accepted. */
export function replay(
  runner: AgentRunner,
  events: readonly unknown[],
  files: Record<string, string> = {},
): { events: AgentEvent[]; finalMessage: string; stdout: string } {
  const req = request();
  const parser = runner.parser(req, runner.plan(req));
  const lines = events.map((event) => (typeof event === "string" ? event : JSON.stringify(event)));
  const seen = lines.flatMap((line) => parser.onStdout(`${line}\r`));
  const stdout = lines.join("\r\n");
  const finished = parser.finish(exit({ exitCode: 0, stdout }, files));
  return {
    events: [...seen, ...(finished.events ?? [])],
    finalMessage: finished.finalMessage,
    stdout,
  };
}

/** The structured result block an agent ends its answer with (invented content). */
export const RESULT_BLOCK = 'HAIL-RESULT-BEGIN\n{"verdict":"pass","findings":[]}\nHAIL-RESULT-END';
