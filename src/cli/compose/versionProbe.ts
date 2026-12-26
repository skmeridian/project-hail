import { BASE_ENV_NAMES } from "../../runners/process/envPolicy.js";
import { absolutePathEntries } from "../../util/programPath.js";
import type { ProbeResult, ProcessHost } from "../../runners/types.js";

const PROBE_MS = 20_000;
const MAX_BYTES = 4096;

/** Asks one CLI for its version. */
export type VersionProbe = (command: string, args: readonly string[]) => Promise<ProbeResult>;

/**
 * Asks a CLI for its version, outside any checkout. Its environment holds the
 * base names only, so it is handed no key and no sign-in, and no proxy either:
 * the address of one can hold a password. `PATH` keeps its absolute entries.
 */
export function versionProbe(
  host: ProcessHost,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): VersionProbe {
  const base = new Set(
    BASE_ENV_NAMES.map((name) => name.toUpperCase()).filter((name) => !name.endsWith("_PROXY")),
  );
  const childEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !base.has(name.toUpperCase())) continue;
    childEnv[name] = name.toUpperCase() === "PATH" ? absolutePathEntries(value, platform) : value;
  }
  return async (command, args) => {
    const limits = { wallClockMs: PROBE_MS, maxStdoutBytes: MAX_BYTES, maxStderrBytes: MAX_BYTES };
    const child = host.spawn({ command, args, cwd, env: childEnv, limits });
    const lines: string[] = [];
    child.onStdoutLine((line) => {
      if (line.trim() !== "") lines.push(line.trim());
    });
    const { exitCode } = await child.exited;
    const [version] = lines;
    return exitCode === 0 && version !== undefined ? { ok: true, version } : { ok: false };
  };
}
