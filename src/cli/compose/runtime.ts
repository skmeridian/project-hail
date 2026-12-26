import type { OutputWatch } from "../closedPipe.js";
import type { ConfigEnv, ConfigFiles } from "../../config/load.js";
import type { ConnectOptions, Db } from "../../core/db.js";
import type { Migration } from "../../core/migrate.js";
import type { Clock } from "../../core/types.js";
import type { FetchFn } from "../../forge/transport.js";

/**
 * Everything the composed process takes from its host: the environment, the
 * file system, the network, time, the database driver and the stop signals.
 *
 * Invariant: `main.ts` builds the one real instance. Nothing under
 * `compose/` reads `process`, so the whole graph can be built in a test from
 * an in-memory `fetch`, a fake clock and a test database.
 */
export interface HostRuntime {
  /** A lookup of names. A value is read only to be used, and is never logged or printed. */
  readonly env: ConfigEnv;
  readonly files: ConfigFiles;
  readonly fetch: FetchFn;
  readonly clock: Clock;
  /** Opens a database pool. Lazy: nothing connects until the first statement. */
  readonly connectDb: (options: ConnectOptions) => Db;
  /** The migrations this build ships, to compare the database's schema against. Never applied here. */
  readonly readMigrations: () => Promise<Migration[]>;
  /** This host's name and process id, for the worker id. */
  readonly hostname: string;
  readonly pid: number;
  /** The platform this host runs on. */
  readonly platform: NodeJS.Platform;
  /** Receives each structured log line (one JSON document, no line break). */
  readonly logLine: (line: string) => void;
  /**
   * Registers a listener for "stop" requests (an interrupt or terminate
   * signal). Each request calls it once. @returns a function that removes it.
   */
  readonly onStop: (listener: () => void) => () => void;
  /** The log's own output. Absent: every line arrives. */
  readonly logOutput?: Pick<OutputWatch, "settled" | "logLost">;
}

/**
 * A reason the process cannot be composed, written for the operator. It names
 * settings and never contains a value, so it is always safe to print.
 */
export class ComposeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComposeError";
  }
}

/** The real clock: wall time and unref'd timers, so a pending timer never keeps a finished process alive. */
export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
  setTimer: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return {
      cancel: () => {
        clearTimeout(timer);
      },
    };
  },
};
