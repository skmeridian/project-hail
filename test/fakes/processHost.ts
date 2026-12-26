import { killReasonOf } from "../../src/runners/types.js";
import type {
  ProcessExit,
  ProcessHost,
  SpawnSpec,
  SpawnedProcess,
} from "../../src/runners/types.js";

const QUIET_EXIT: ProcessExit = {
  exitCode: 0,
  durationMs: 0,
  timedOut: false,
  idleKilled: false,
  postFinalKilled: false,
  aborted: false,
  stdoutTruncated: false,
};

/** A scripted child: the test decides what it prints and how it ends. */
export class FakeProcess implements SpawnedProcess {
  readonly pid: number | undefined;
  readonly spec: SpawnSpec;
  readonly exited: Promise<ProcessExit>;
  /** True once `markFinal` was called. */
  finalMarked = false;
  /** How many times `kill` was called. */
  killCalls = 0;
  private ended = false;
  private readonly stdout: ((line: string) => void)[] = [];
  private readonly stderr: ((line: string) => void)[] = [];
  private resolveExited: (exit: ProcessExit) => void = () => undefined;

  constructor(pid: number | undefined, spec: SpawnSpec) {
    this.pid = pid;
    this.spec = spec;
    this.exited = new Promise((resolve) => {
      this.resolveExited = resolve;
    });
  }

  /** True until the test ends the process or something kills it. */
  get running(): boolean {
    return !this.ended;
  }

  onStdoutLine(listener: (line: string) => void): void {
    this.stdout.push(listener);
  }

  onStderrLine(listener: (line: string) => void): void {
    this.stderr.push(listener);
  }

  markFinal(): void {
    this.finalMarked = true;
  }

  kill(): Promise<void> {
    this.killCalls += 1;
    this.end({ exitCode: null, aborted: true });
    return Promise.resolve();
  }

  /** Delivers stdout lines to the listeners. */
  printOut(...lines: string[]): void {
    for (const line of lines) for (const listener of this.stdout) listener(line);
  }

  /** Delivers stderr lines to the listeners. */
  printErr(...lines: string[]): void {
    for (const line of lines) for (const listener of this.stderr) listener(line);
  }

  /** Ends the process. The first ending wins, as with a real process. */
  end(exit: Partial<ProcessExit> = {}): void {
    if (this.ended) return;
    this.ended = true;
    const merged = { ...QUIET_EXIT, ...exit };
    this.resolveExited({ ...merged, killReason: killReasonOf(merged) });
  }
}

/** A host whose processes end as they do, but which reports each one as still alive. */
export function neverGone(host: ProcessHost): ProcessHost {
  return {
    spawn: (spec) => {
      const child = host.spawn(spec);
      return {
        pid: child.pid,
        onStdoutLine: (listener) => {
          child.onStdoutLine(listener);
        },
        onStderrLine: (listener) => {
          child.onStderrLine(listener);
        },
        markFinal: () => {
          child.markFinal();
        },
        kill: () => child.kill(),
        exited: child.exited.then((exit) => ({ ...exit, killFailed: true as const })),
      };
    },
    killTree: (pid) => host.killTree(pid),
    isAlive: (pid) => host.isAlive(pid),
  };
}

/**
 * An in-memory {@link ProcessHost}. Nothing is started; every spawn hands
 * back a {@link FakeProcess} the test drives. `onSpawn` lets a test script a
 * child the moment it is created.
 */
export class FakeProcessHost implements ProcessHost {
  readonly spawned: FakeProcess[] = [];
  /** Called for every new child, before `spawn` returns. */
  onSpawn: ((child: FakeProcess) => void) | undefined;
  /** When set, the next spawn fails to launch with this message. */
  failNextLaunch: string | undefined;
  private nextPid = 5000;

  spawn(spec: SpawnSpec): SpawnedProcess {
    const failure = this.failNextLaunch;
    this.failNextLaunch = undefined;
    const child = new FakeProcess(failure === undefined ? this.nextPid++ : undefined, spec);
    this.spawned.push(child);
    if (failure !== undefined) child.end({ exitCode: null, launchError: failure });
    else this.onSpawn?.(child);
    return child;
  }

  killTree(pid: number): Promise<boolean> {
    const child = this.spawned.find((entry) => entry.pid === pid && entry.running);
    if (child === undefined) return Promise.resolve(false);
    child.end({ exitCode: null, aborted: true });
    return Promise.resolve(true);
  }

  isAlive(pid: number): boolean {
    return this.spawned.some((entry) => entry.pid === pid && entry.running);
  }

  /** Pids still running. Empty at the end of a test means nothing leaked. */
  livePids(): number[] {
    return this.spawned.flatMap((entry) =>
      entry.running && entry.pid !== undefined ? [entry.pid] : [],
    );
  }
}
