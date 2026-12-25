import type {
  AgentEvent,
  AgentRunner,
  ExitInfo,
  FailureVerdict,
  LaunchPlan,
  RunRequest,
} from "../../../src/runners/types.js";

/** What a test can change about the {@link lineRunner}. */
export interface LineRunnerOptions {
  readonly plan?: Partial<LaunchPlan>;
  readonly classify?: (exit: ExitInfo) => FailureVerdict;
  /** Calls made to `classify`, for asserting that it was (not) asked. */
  readonly classifyCalls?: ExitInfo[];
}

/**
 * An invented CLI adapter with a line protocol, for executor tests:
 * `INIT <model>`, `SAY <text>`, `TOOL <name> <input>`, `USAGE <in> <out>`,
 * `FINAL <text>` and `FINAL-ERROR <text>`; anything else is a raw line.
 */
export function lineRunner(options: LineRunnerOptions = {}): AgentRunner {
  const parse = (stream: "stdout" | "stderr", line: string): AgentEvent[] => {
    const [word = "", ...rest] = line.split(" ");
    const text = rest.join(" ");
    if (stream === "stdout") {
      if (word === "INIT") return [{ kind: "init", model: text }];
      if (word === "SAY") return [{ kind: "text", text }];
      if (word === "TOOL") {
        return [{ kind: "tool", name: rest[0] ?? "", input: rest.slice(1).join(" ") }];
      }
      if (word === "USAGE") {
        return [{ kind: "usage", inputTokens: Number(rest[0]), outputTokens: Number(rest[1]) }];
      }
      if (word === "FINAL") return [{ kind: "final", text }];
      if (word === "FINAL-ERROR") return [{ kind: "final", text, isError: true }];
      if (word === "BROKEN") throw new Error("parser bug");
    }
    return [{ kind: "raw", stream, line }];
  };
  return {
    family: "cli",
    id: "widget-cli",
    profiles: { "read-only": "tool-policy", "workspace-write": "prompt-only" },
    authModes: ["subscription", "api-key"],
    defaults: { model: "widget-default" },
    local: false,
    plan: (request: RunRequest) => ({
      command: "widget-agent",
      args: ["--print"],
      stdin: request.prompt,
      env: { inherit: [], set: {}, strip: [] },
      ...options.plan,
    }),
    parser: () => {
      let final = "";
      return {
        onStdout: (line) => {
          const events = parse("stdout", line);
          for (const event of events) if (event.kind === "final") final = event.text ?? "";
          return events;
        },
        onStderr: (line) => parse("stderr", line),
        finish: () => ({ finalMessage: final }),
      };
    },
    classify: (exit) => {
      options.classifyCalls?.push(exit);
      return options.classify?.(exit) ?? { class: "none" };
    },
  };
}
