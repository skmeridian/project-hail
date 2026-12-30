import type { ConfigFiles, ConfigOrigin } from "../../config/load.js";
import { parseConfigText } from "../../config/parse.js";
import { stopsIn, withStops } from "../../config/stops.js";
import type { Stops } from "../../config/stops.js";
import type { HailConfig } from "../../config/types.js";
import type { Clock, LogFields, Logger } from "../../core/types.js";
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

/** How long a text that takes something away, or cannot be used, must stay the same before it counts. */
const SETTLE_MS = 500;

/** Where the configuration comes from, and how to read it again. */
export interface ConfigSource {
  readonly origin: ConfigOrigin;
  readonly files: ConfigFiles;
  readonly clock: Pick<Clock, "sleep">;
  /** How the first configuration was made from its text. Omitted: from the text alone. */
  readonly parse?: (text: string) => HailConfig;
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
 *   repositories, or be broken only for now. So a text that takes something
 *   away ({@link takesAway}) or cannot be used counts only when a second read,
 *   half a second later, finds the same text.
 * - The text decides whether the file changed, not its size and time: those
 *   can stay the same when a mounted file is replaced, and the repository
 *   that was added would be ignored for good.
 */
export function followConfig(
  first: HailConfig,
  source: ConfigSource & {
    /** Told once for each text that cannot be used, null when there is none. The answer joins the log line. */
    readonly onUnusable?: (reason: string, text: string | null) => LogFields;
  },
  log: Logger,
): ConfigNow {
  const { origin, files, clock } = source;
  let config = first;
  /** The text that was read last, and why it cannot be used. */
  let seen: { readonly text: string | null; readonly reason?: string } | undefined;
  const refuse = (text: string | null, reason: string): never => {
    if (seen?.reason !== reason || seen.text !== text) {
      log.event("config.reread-failed.warn", { reason, ...source.onUnusable?.(reason, text) });
    }
    seen = { text, reason };
    throw new ComposeError(`the configuration file cannot be used (${reason})`);
  };
  /** The configuration in a text, or why it cannot be used. */
  const judge = (text: string | null): HailConfig | string => {
    if (text === null) return "unreadable";
    try {
      const next = (source.parse ?? parseConfigText)(text);
      return next.default_forge === first.default_forge ? next : "default-forge-changed";
    } catch {
      return "invalid";
    }
  };
  /** `before`: the text a read half a second ago found, when that one has to settle. */
  const read = async (path: string, before?: string | null): Promise<HailConfig> => {
    const text = await files.readText(path).catch(() => null);
    if (seen !== undefined && text === seen.text) {
      return seen.reason === undefined ? config : refuse(text, seen.reason);
    }
    const next = judge(text);
    if (text !== before && (typeof next === "string" || takesAway(config, next))) {
      await clock.sleep(SETTLE_MS);
      return read(path, text);
    }
    if (typeof next === "string") return refuse(text, next);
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

/** The warning about a file that cannot be used. It names repositories of the configuration in use only. */
function unusable(reason: string, { off, shadow, handedOver }: Stops): string {
  const taken = [
    ...(off.length === 0 ? [] : [`${off.join(", ")}: stopped`]),
    ...(shadow.length === 0 ? [] : [`${shadow.join(", ")}: shadow mode only`]),
    ...(handedOver.length === 0 ? [] : [`${handedOver.join(", ")}: left to another instance`]),
  ];
  const start = `WARNING: the configuration file cannot be used (${reason}), so this worker goes on with what it read before`;
  return taken.length === 0
    ? `${start}. It found nothing in the file that stops a repository, so every one is STILL SERVED as before, ` +
        "also one that you meant to stop. Repair the file, or stop the worker.\n"
    : `${start}, except for what the file stops: ${taken.join("; ")}. ` +
        "Every other repository is STILL SERVED as before. Repair the file.\n";
}

/**
 * What the file says now, for the two questions whether a repository is still
 * to be served and whether it is still `live`.
 *
 * Invariants:
 * - `reread` does not throw. While the file cannot be used, it is what was
 *   read last: a typing mistake must not stop every repository.
 * - Only the stops that such a file still says clearly are taken from it
 *   ({@link stopsIn}). They hold until the file can be used again: a second
 *   mistake does not take them back.
 */
export function followStops(
  first: HailConfig,
  source: ConfigSource,
  { log, warn }: { readonly log: Logger; readonly warn: (text: string) => void },
): ConfigNow {
  let stopped: HailConfig | undefined;
  const known = (): HailConfig => stopped ?? current.known();
  const onUnusable = (reason: string, text: string | null): LogFields => {
    const stops = stopsIn(text ?? "", known());
    stopped = withStops(known(), stops);
    warn(unusable(reason, stops));
    const { off, shadow, handedOver } = stops;
    return { off: [...off], shadow: [...shadow], handedOver: [...handedOver] };
  };
  const current = followConfig(first, { ...source, onUnusable }, log);
  const reread = async (): Promise<HailConfig> => {
    try {
      const config = await current.reread();
      stopped = undefined;
      return config;
    } catch {
      return known();
    }
  };
  return { known, reread };
}
