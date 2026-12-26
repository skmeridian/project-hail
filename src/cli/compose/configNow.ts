import type { ConfigFiles, ConfigOrigin } from "../../config/load.js";
import { parseConfigText } from "../../config/parse.js";
import type { HailConfig } from "../../config/types.js";
import type { Logger } from "../../core/types.js";
import { ComposeError } from "./runtime.js";

/** The configuration of a process that outlives a change to its file. */
export interface ConfigNow {
  /** As it was read last. */
  readonly known: () => HailConfig;
  /**
   * As the file says now. It is parsed only when its text changed, and
   * callers at the same time share one read, so this may be asked for every
   * request.
   *
   * @throws {ComposeError} when the file cannot be read or used: then nobody
   *   knows what is configured, and the caller must not act as if it did.
   */
  readonly reread: () => Promise<HailConfig>;
}

/**
 * Follows the file a process was configured from.
 *
 * Invariants:
 * - A file that cannot be used never replaces the configuration in use, and
 *   is reported once for each text, by the names of its settings only.
 * - `default_forge` is part of every thread's key, so a file with another
 *   one is not taken over by a running process; it needs a restart.
 * - A configuration from the environment cannot change while the process runs.
 * - The text decides whether the file changed, not its size and time: those
 *   can stay the same when a mounted file is replaced, and the repository
 *   that was added would be ignored for good.
 */
export function followConfig(
  first: HailConfig,
  source: {
    readonly origin: ConfigOrigin;
    readonly files: ConfigFiles;
    /** Told once for each text that cannot be used, for a person who reads no log. */
    readonly onUnusable?: (reason: string) => void;
  },
  log: Logger,
): ConfigNow {
  const { origin, files } = source;
  let config = first;
  /** The text that was read last, and why it cannot be used. */
  let seen: { readonly text: string | null; readonly reason?: string } | undefined;
  const refuse = (text: string | null, reason: string): never => {
    if (seen?.reason !== reason || seen.text !== text) {
      log.event("config.reread-failed.warn", { reason });
      source.onUnusable?.(reason);
    }
    seen = { text, reason };
    throw new ComposeError(`the configuration file cannot be used (${reason})`);
  };
  const read = async (path: string): Promise<HailConfig> => {
    const text = await files.readText(path).catch(() => null);
    if (text === null) return refuse(null, "unreadable");
    if (seen !== undefined && text === seen.text) {
      return seen.reason === undefined ? config : refuse(text, seen.reason);
    }
    let next: HailConfig;
    try {
      next = parseConfigText(text);
    } catch {
      return refuse(text, "invalid");
    }
    if (next.default_forge !== first.default_forge) return refuse(text, "default-forge-changed");
    const names = (of: HailConfig): string => Object.keys(of.repos).sort().join("\n");
    if (names(next) !== names(config)) {
      log.event("config.reread", { repos: Object.keys(next.repos).length });
    }
    config = next;
    seen = { text };
    return config;
  };
  let reading: Promise<HailConfig> | undefined;
  return {
    known: () => config,
    reread: () => {
      if (origin.kind === "env") return Promise.resolve(config);
      reading ??= read(origin.path).finally(() => {
        reading = undefined;
      });
      return reading;
    },
  };
}

/** The configuration of a process that does not follow its file. */
export function fixedConfig(config: HailConfig): ConfigNow {
  return { known: () => config, reread: () => Promise.resolve(config) };
}

/**
 * What the file says now, for the two questions whether a repository is still
 * to be served and whether it is still `live`. While the file cannot be used
 * it is what was read last, and `reread` does not throw: a typing mistake must
 * not stop every repository. That keeps serving one that was taken out in the
 * same edit, so the warning says exactly this.
 */
export function followStops(
  first: HailConfig,
  source: { readonly origin: ConfigOrigin; readonly files: ConfigFiles },
  { log, warn }: { readonly log: Logger; readonly warn: (text: string) => void },
): ConfigNow {
  const current = followConfig(
    first,
    {
      ...source,
      onUnusable: (reason) => {
        warn(
          `WARNING: the configuration file cannot be used (${reason}), so this worker goes on with ` +
            "what it read before. A repository that you took out of the file, or set to off or " +
            "shadow, in the same edit is STILL SERVED as before. Repair the file, or stop the " +
            "worker.\n",
        );
      },
    },
    log,
  );
  const { known } = current;
  return { known, reread: () => current.reread().catch(known) };
}
