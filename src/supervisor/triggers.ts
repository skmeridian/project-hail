import { readFile } from "node:fs/promises";

import type { ReloadCompletion, ReloadRequestStore } from "./store.js";

/** A wish to reload, as reported by a trigger. */
export interface ReloadDemand {
  /** What asked: `signal`, `version-file` or `request`. Logged, never interpreted. */
  readonly source: string;
  /** Reload request rows this demand answers, when it came from the store. */
  readonly requestIds?: readonly string[];
}

/**
 * One way to ask the supervisor for a reload. Triggers are polled, so no
 * trigger needs a timer or a thread of its own, and a demand that arrives
 * while a reload is in progress is simply seen on the next poll.
 */
export interface ReloadTrigger {
  /** Stable name for log events. */
  readonly id: string;
  /** Returns a demand when a reload was asked for since the last poll, else null. */
  poll(): Promise<ReloadDemand | null>;
  /** Tells the trigger how its demand ended, so it can answer whoever asked. */
  settle?(demand: ReloadDemand, completion: ReloadCompletion): Promise<void>;
  /** Releases anything the trigger holds (a signal listener). */
  close?(): void;
}

/** The part of `process` a signal trigger needs. */
export interface SignalSource {
  on(signal: string, listener: () => void): unknown;
  off(signal: string, listener: () => void): unknown;
}

/**
 * True where the operating system has a signal an operator can send to ask
 * for a reload. Windows has none; there the control file and the reload
 * request row are the triggers.
 */
export function hasReloadSignal(platform: string): boolean {
  return platform !== "win32";
}

/**
 * Reload on a signal (SIGHUP by default). The listener only sets a flag; the
 * reload itself happens on the supervisor's next poll, never inside the
 * signal handler. Several signals before a poll count as one reload.
 */
export function signalTrigger(source: SignalSource, signal = "SIGHUP"): ReloadTrigger {
  let pending = false;
  const listener = (): void => {
    pending = true;
  };
  source.on(signal, listener);
  return {
    id: "signal",
    poll(): Promise<ReloadDemand | null> {
      if (!pending) return Promise.resolve(null);
      pending = false;
      return Promise.resolve({ source: "signal" });
    },
    close(): void {
      source.off(signal, listener);
    },
  };
}

/** Reads a small text file. The file system boundary of the control-file trigger. */
export interface TextFileReader {
  /** The file's content, or null when the file does not exist. */
  read(path: string): Promise<string | null>;
}

/** {@link TextFileReader} over the real file system. */
export const nodeTextFileReader: TextFileReader = {
  async read(path: string): Promise<string | null> {
    try {
      return await readFile(path, "utf8");
    } catch (err) {
      if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
        return null;
      }
      throw err;
    }
  },
};

/** The meaningful content of a version file: trimmed (so CRLF-safe), or null when empty or absent. */
export function versionOf(content: string | null): string | null {
  const trimmed = content?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

/**
 * Reload when the watched version file changes. The first poll only records
 * what is there. A missing or empty file never triggers, and each new content
 * triggers once, so a build that was rejected is not retried in a loop.
 * The file is a doorbell, not state: nothing is lost if it disappears.
 */
export function versionFileTrigger(reader: TextFileReader, path: string): ReloadTrigger {
  let primed = false;
  let seen: string | null = null;
  return {
    id: "version-file",
    async poll(): Promise<ReloadDemand | null> {
      const current = versionOf(await reader.read(path));
      if (!primed) {
        primed = true;
        seen = current;
        return null;
      }
      if (current === null || current === seen) return null;
      seen = current;
      return { source: "version-file" };
    },
  };
}

/**
 * Reload on request rows addressed to this supervisor (what `hail reload`
 * writes; works on every platform). All pending rows become one demand, and
 * each row is completed with the outcome so the requester can read it. A row
 * stays pending until it is settled, so a supervisor that dies mid-reload
 * answers it after restart.
 */
export function requestTrigger(reloads: ReloadRequestStore, supervisor: string): ReloadTrigger {
  return {
    id: "request",
    async poll(): Promise<ReloadDemand | null> {
      const pending = await reloads.pending(supervisor);
      if (pending.length === 0) return null;
      return { source: "request", requestIds: pending.map((request) => request.id) };
    },
    async settle(demand: ReloadDemand, completion: ReloadCompletion): Promise<void> {
      if (demand.requestIds !== undefined) await reloads.complete(demand.requestIds, completion);
    },
  };
}

/**
 * A version source that reads the build version from a file.
 * @throws when the file is missing or empty: a generation is never started from an unknown build.
 */
export function fileVersionSource(reader: TextFileReader, path: string): () => Promise<string> {
  return async () => {
    const version = versionOf(await reader.read(path));
    if (version === null) throw new Error("the version file is missing or empty");
    return version;
  };
}
