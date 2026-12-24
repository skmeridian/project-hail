import type {
  ProcessExit,
  ProcessHost,
  SpawnedProcess,
  SpawnSpec,
} from "../../../src/runners/types.js";
import { ToolError } from "../../../src/runners/direct/toolHost.js";
import type { ToolHost } from "../../../src/runners/direct/toolHost.js";

/**
 * An in-memory {@link ToolHost}: files in a map, every call recorded. It
 * models the two behaviours tests rely on, refusing writes when read-only
 * and replacing exactly one occurrence, and nothing else.
 */
export class FakeToolHost implements ToolHost {
  readonly calls: { tool: string; input: unknown }[] = [];
  readonly files: Map<string, string>;
  readonly canWrite: boolean;
  readonly commands: readonly string[];

  constructor(
    init: {
      files?: Readonly<Record<string, string>>;
      canWrite?: boolean;
      commands?: readonly string[];
    } = {},
  ) {
    this.files = new Map(Object.entries(init.files ?? {}));
    this.canWrite = init.canWrite ?? false;
    this.commands = init.commands ?? [];
  }

  readFile(input: { path: string }) {
    this.calls.push({ tool: "readFile", input });
    const text = this.files.get(input.path);
    if (text === undefined) {
      return Promise.reject(new ToolError("not-found", `no such file: ${input.path}`));
    }
    const lines = text.split("\n");
    return Promise.resolve({
      text,
      firstLine: 1,
      lastLine: lines.length,
      totalLines: lines.length,
      truncated: false,
    });
  }

  listDir(input: { path: string }) {
    this.calls.push({ tool: "listDir", input });
    const entries = [...this.files.keys()].sort().map((name) => ({ name, kind: "file" as const }));
    return Promise.resolve({ entries, truncated: false });
  }

  search(input: { query: string }) {
    this.calls.push({ tool: "search", input });
    const matches = [...this.files.entries()].flatMap(([path, text]) =>
      text
        .split("\n")
        .flatMap((line, index) =>
          line.includes(input.query) ? [{ path, line: index + 1, text: line }] : [],
        ),
    );
    return Promise.resolve({ matches, truncated: false });
  }

  applyEdit(input: { path: string; oldText: string; newText: string }) {
    this.calls.push({ tool: "applyEdit", input });
    if (!this.canWrite) return Promise.reject(new ToolError("not-allowed", "read-only run"));
    const current = this.files.get(input.path);
    if (current === undefined) {
      this.files.set(input.path, input.newText);
      return Promise.resolve({ created: true });
    }
    this.files.set(input.path, current.replace(input.oldText, input.newText));
    return Promise.resolve({ created: false });
  }

  runCommand(input: { command: string; args: readonly string[] }) {
    this.calls.push({ tool: "runCommand", input });
    if (!this.canWrite) return Promise.reject(new ToolError("not-allowed", "read-only run"));
    return Promise.resolve({ exitCode: 0, output: "ok\n", truncated: false, timedOut: false });
  }
}

/** What a scripted child process prints and how it ends. */
export interface ScriptedProcess {
  readonly stdout?: readonly string[];
  readonly stderr?: readonly string[];
  readonly exit?: Partial<ProcessExit>;
}

/**
 * A {@link ProcessHost} that starts nothing. It records every spawn request
 * and plays back a scripted child, so tests can assert exactly what would
 * have been executed.
 */
export class FakeProcessHost implements ProcessHost {
  readonly spawned: SpawnSpec[] = [];
  private readonly script: ScriptedProcess;

  constructor(script: ScriptedProcess = {}) {
    this.script = script;
  }

  spawn(spec: SpawnSpec): SpawnedProcess {
    this.spawned.push(spec);
    const out: ((line: string) => void)[] = [];
    const err: ((line: string) => void)[] = [];
    const script = this.script;
    const exited = Promise.resolve().then((): ProcessExit => {
      for (const line of script.stdout ?? []) out.forEach((listener) => listener(line));
      for (const line of script.stderr ?? []) err.forEach((listener) => listener(line));
      return {
        exitCode: 0,
        durationMs: 1,
        timedOut: false,
        idleKilled: false,
        postFinalKilled: false,
        aborted: false,
        stdoutTruncated: false,
        ...script.exit,
      };
    });
    return {
      pid: 4242,
      onStdoutLine: (listener) => void out.push(listener),
      onStderrLine: (listener) => void err.push(listener),
      markFinal: () => undefined,
      kill: () => Promise.resolve(),
      exited,
    };
  }

  killTree(): Promise<boolean> {
    return Promise.resolve(false);
  }

  isAlive(): boolean {
    return false;
  }
}
