import type {
  ProcessExit,
  ProcessHost,
  SpawnSpec,
  SpawnedProcess,
} from "../../src/runners/types.js";

/** A {@link ProcessExit} with every flag off. */
export function exitOf(exitCode: number | null, launchError?: string): ProcessExit {
  const exit = {
    exitCode,
    durationMs: 0,
    timedOut: false,
    idleKilled: false,
    postFinalKilled: false,
    aborted: false,
    stdoutTruncated: false,
  };
  return launchError === undefined ? exit : { ...exit, launchError };
}

/** A child that exists only in memory. The test decides when it prints and when it ends. */
export class FakeProcess implements SpawnedProcess {
  readonly exited: Promise<ProcessExit>;
  /** True once `kill` was called on this process. */
  killed = false;
  running: boolean;
  private finish: (exit: ProcessExit) => void = () => undefined;
  private readonly listeners = {
    stdout: [] as ((line: string) => void)[],
    stderr: [] as ((line: string) => void)[],
  };

  constructor(
    readonly spec: SpawnSpec,
    readonly pid: number | undefined,
    launchError?: string,
  ) {
    this.exited = new Promise((resolve) => {
      this.finish = resolve;
    });
    this.running = pid !== undefined;
    if (pid === undefined) this.finish(exitOf(null, launchError ?? "spawn failed"));
  }

  onStdoutLine(listener: (line: string) => void): void {
    this.listeners.stdout.push(listener);
  }

  onStderrLine(listener: (line: string) => void): void {
    this.listeners.stderr.push(listener);
  }

  markFinal(): void {}

  kill(): Promise<void> {
    this.killed = true;
    this.exit(null);
    return Promise.resolve();
  }

  /** Ends the process as if it exited by itself. */
  exit(code: number | null = 0): void {
    if (!this.running) return;
    this.running = false;
    this.finish(exitOf(code));
  }

  /** Makes the process print one line. */
  print(line: string, stream: "stdout" | "stderr" = "stdout"): void {
    for (const listener of this.listeners[stream]) listener(line);
  }
}

/** In-memory {@link ProcessHost}: records every spawn and never starts anything. */
export class FakeProcessHost implements ProcessHost {
  readonly spawned: FakeProcess[] = [];
  /** Pids of processes "left over" from an earlier supervisor, for adoption tests. */
  readonly foreign = new Set<number>();
  readonly killedTrees: number[] = [];
  /** When true, the next spawn fails to launch. */
  failNextSpawn = false;
  private nextPid = 1000;

  spawn(spec: SpawnSpec): FakeProcess {
    const failed = this.failNextSpawn;
    this.failNextSpawn = false;
    const child = new FakeProcess(spec, failed ? undefined : this.nextPid++);
    this.spawned.push(child);
    return child;
  }

  killTree(pid: number): Promise<boolean> {
    this.killedTrees.push(pid);
    return Promise.resolve(this.foreign.delete(pid));
  }

  isAlive(pid: number): boolean {
    return (
      this.foreign.has(pid) || this.spawned.some((child) => child.pid === pid && child.running)
    );
  }

  /** The most recently spawned process. */
  last(): FakeProcess {
    const child = this.spawned.at(-1);
    if (child === undefined) throw new Error("nothing was spawned");
    return child;
  }
}
