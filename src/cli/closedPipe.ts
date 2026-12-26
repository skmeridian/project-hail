/** Commands whose output is their log. Nobody would hear what they go on doing without it. */
const LOGS: readonly string[] = ["worker", "serve", "tick", "poll", "gc"];

/** The part of an output stream that is watched. */
interface Output {
  on(event: "error", listener: (error: Error) => void): unknown;
  write(text: string, done: () => void): unknown;
}

type OnStop = (listener: () => void) => () => void;

/** What {@link watchOutput} gives the entry point. */
export interface OutputWatch {
  /** The stop requests a command listens for: the signals, and a log that broke. */
  readonly onStop: OnStop;
  /** True once a log broke: whatever the command says, it did not end well. */
  readonly logLost: () => boolean;
  /** Resolves when everything written so far arrived or failed, and a failure was acted on. */
  readonly settled: () => Promise<void>;
}

/**
 * What to do when the output of a command fails.
 *
 * - **A list.** Its reader may close it early (`hail decisions | head`); that
 *   is no fault, so the command ends as it would have and prints no error.
 *   Every other failure is thrown on.
 * - **A log.** The command is stopped as by two interrupts, the second of which
 *   means "do not finish what you are doing": a worker ends its agents, gives
 *   its jobs back and frees its repositories. Thrown on, the error would end
 *   the process at once and leave the agents running without it. With
 *   `--follow` a list goes on for as long as the run does, so it ends like that
 *   too.
 *
 * Invariants: a log that fails again and again while the command ends asks
 * once and throws never; a listener that comes after the failure is asked,
 * too, so a worker that was still starting does not go on unheard. A failure
 * of standard error is never thrown: it is where the error would be reported.
 */
export function watchOutput(
  argv: readonly string[],
  streams: { readonly stdout: Output; readonly stderr: Output },
  onSignal: OnStop,
): OutputWatch {
  const goesOn = LOGS.includes(argv[0] ?? "") || argv.includes("--follow");
  const logs = goesOn && !argv.includes("--help");
  const listeners = new Set<() => void>();
  let lost = false;
  const stop = (listener: () => void): void => {
    listener();
    listener();
  };

  streams.stdout.on("error", (error) => {
    if (!logs) {
      const closed = "code" in error && (error.code === "EPIPE" || error.code === "EOF");
      if (closed) return;
      throw error;
    }
    if (lost) return;
    lost = true;
    for (const listener of [...listeners]) stop(listener);
  });
  streams.stderr.on("error", () => undefined);

  return {
    logLost: () => lost,
    settled: () =>
      new Promise((resolve) => {
        // The stream reports the failure right after it calls back.
        streams.stdout.write("", () => setImmediate(resolve));
      }),
    onStop: (listener) => {
      const removeSignal = onSignal(listener);
      listeners.add(listener);
      if (lost) {
        queueMicrotask(() => {
          if (listeners.has(listener)) stop(listener);
        });
      }
      return () => {
        listeners.delete(listener);
        removeSignal();
      };
    },
  };
}
