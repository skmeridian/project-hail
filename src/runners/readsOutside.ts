/**
 * Whether an agent stays inside its checkout on THIS machine. An adapter says
 * where that was tried; anywhere else nobody knows. Pure.
 */
import type { CapabilityProfile, ReadsOutside, RunnerInfo } from "./types.js";

/** The platforms on which, and the version from which on, a CLI was seen to refuse. */
export interface TriedOn {
  readonly platforms: readonly string[];
  readonly from_version: string;
}

const NUMBERS = /\d{1,9}(?:\.\d{1,9})+/u;

/** Whether the first version named in `output` is `from` or later. False when it names none. */
export function atLeastVersion(output: string, from: string): boolean {
  const parts = (text: string): number[] | undefined =>
    NUMBERS.exec(text)?.[0].split(".").map(Number);
  const have = parts(output);
  const want = parts(from);
  if (have === undefined || want === undefined) return false;
  for (let i = 0; i < Math.max(have.length, want.length); i += 1) {
    const difference = (have[i] ?? 0) - (want[i] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/**
 * What a runner's statement is worth here. `untried` says why a `no` does not
 * count. `versionOf` is asked only when the answer depends on it; it gives
 * null when the version could not be read. Absent: a `no` holds for whatever
 * version is installed, and the caller has to say that it did not look.
 */
export async function readsOutsideHere(
  runner: Pick<RunnerInfo, "readsOutside" | "refusalTriedOn"> | undefined,
  profile: CapabilityProfile,
  platform: string,
  versionOf?: () => Promise<string | null>,
): Promise<{ readonly reads: ReadsOutside; readonly untried?: string }> {
  const reads = runner?.readsOutside?.[profile] ?? "unknown";
  const tried = runner?.refusalTriedOn?.[profile];
  if (reads !== "no" || tried === undefined) return { reads };
  if (!tried.platforms.includes(platform)) {
    return { reads: "unknown", untried: `not tried on this platform (${platform})` };
  }
  if (versionOf === undefined) return { reads };
  const version = await versionOf();
  if (version !== null && atLeastVersion(version, tried.from_version)) return { reads };
  const seen =
    (version === null ? undefined : NUMBERS.exec(version)?.[0]) ?? "it could not be read";
  return {
    reads: "unknown",
    untried: `not tried on this version (${seen}; tried from ${tried.from_version} on)`,
  };
}
