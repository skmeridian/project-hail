import type { ConfigFiles, ConfigOrigin } from "../../config/load.js";
import { parseConfigText } from "../../config/parse.js";
import type { HailConfig } from "../../config/types.js";
import type { Clock, Logger } from "../../core/types.js";
import { writeModeFor } from "./forges.js";
import { stricterMode } from "./jobModes.js";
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

/** How long a text that takes something away must stay the same before it counts. */
const SETTLE_MS = 500;

/** Where the configuration comes from, and how to read it again. */
export interface ConfigSource {
  readonly origin: ConfigOrigin;
  readonly files: ConfigFiles;
  readonly clock: Pick<Clock, "sleep">;
}

/**
 * True when `next` serves a repository less than `now` does: it is gone,
 * routed elsewhere, or in a stricter mode. Pure.
 */
export function takesAway(now: HailConfig, next: HailConfig): boolean {
  const [from, to] = [writeModeFor(now), writeModeFor(next)];
  return Object.values(now.repos).some(({ slug, forge }) => {
    const repo = { forgeId: forge, slug };
    return stricterMode(from(repo), to(repo)) !== from(repo);
  });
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
 * - A file that is only half written can be valid and list fewer
 *   repositories. So a text that takes something away ({@link takesAway})
 *   counts only when a second read, half a second later, finds the same text.
 * - The text decides whether the file changed, not its size and time: those
 *   can stay the same when a mounted file is replaced, and the repository
 *   that was added would be ignored for good.
 */
export function followConfig(
  first: HailConfig,
  source: ConfigSource & {
    /** Told once for each text that cannot be used, for a person who reads no log. */
    readonly onUnusable?: (reason: string) => void;
  },
  log: Logger,
): ConfigNow {
  const { origin, files, clock } = source;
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
  /** `before`: the text a read half a second ago found, when that one takes something away. */
  const read = async (path: string, before?: string): Promise<HailConfig> => {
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
    if (text !== before && takesAway(config, next)) {
      await clock.sleep(SETTLE_MS);
      return read(path, text);
    }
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
  source: ConfigSource,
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
