import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { freemem } from "node:os";
import { posix } from "node:path";
import { availableMemory } from "node:process";
import type { MemoryProbe } from "./memoryGate.js";

/** What the memory probe reads from the machine. Injected so every platform is testable on any other. */
export interface MemorySources {
  readonly platform: string;
  /** The runtime's own figure: honours a container limit, but counts cached files as used there. */
  runtimeAvailable(): number;
  /** Memory available on the whole machine, whatever limit applies to this process. */
  machineAvailable(): number;
  /** The text of a small kernel file, or null when it cannot be read. */
  readText(path: string): string | null;
  /** The output of macOS `vm_stat`, or null when it cannot be run. */
  vmStat(): string | null;
}

const CGROUP_ROOT = "/sys/fs/cgroup";

/** A non-negative whole number, or null: `max` (no limit) and anything unexpected are null. */
function wholeNumber(text: string | null | undefined): number | null {
  const trimmed = text?.trim() ?? "";
  return /^[0-9]+$/u.test(trimmed) ? Number(trimmed) : null;
}

/**
 * Memory left under the control-group (version 2) limits that apply to this
 * process, or null when there is none that can be read. The process's own
 * group and every group above it are checked, because a limit on a parent
 * binds just as hard; the tightest one wins.
 *
 * The kernel counts file cache against the limit but gives it back before it
 * runs out, so inactive cache is added back. A checkout or a dependency
 * install fills that cache, and a container would otherwise look full for as
 * long as it lives.
 */
export function cgroupAvailable(readText: (path: string) => string | null): number | null {
  const line = readText("/proc/self/cgroup")
    ?.split(/\r?\n/u)
    .find((entry) => entry.startsWith("0::/"));
  if (line === undefined) return null;
  let tightest: number | null = null;
  for (let group = posix.normalize(line.slice(3)); ; group = posix.dirname(group)) {
    const dir = posix.join(CGROUP_ROOT, group);
    const limit = wholeNumber(readText(posix.join(dir, "memory.max")));
    const used = wholeNumber(readText(posix.join(dir, "memory.current")));
    if (limit !== null && used !== null) {
      const stat = readText(posix.join(dir, "memory.stat")) ?? "";
      const cache = wholeNumber(/^inactive_file ([0-9]+)$/mu.exec(stat)?.[1]) ?? 0;
      const left = Math.max(0, limit - Math.max(0, used - cache));
      tightest = tightest === null ? left : Math.min(tightest, left);
    }
    if (group === "/") return tightest;
  }
}

/**
 * Available memory from `vm_stat` output, or null when it does not parse.
 * macOS keeps almost no page free on purpose; inactive and speculative pages
 * are what it hands out next, so they count as available.
 */
export function vmStatAvailable(output: string): number | null {
  const pageSize = wholeNumber(/page size of ([0-9]+) bytes/u.exec(output)?.[1]);
  if (pageSize === null) return null;
  let pages = 0;
  for (const name of ["free", "inactive", "speculative"]) {
    const count = wholeNumber(new RegExp(`^Pages ${name}:\\s+([0-9]+)\\.`, "mu").exec(output)?.[1]);
    if (count === null) return null;
    pages += count;
  }
  return pages * pageSize;
}

/** Combines the sources of one platform into the memory still available. */
export function readAvailableMemory(sources: MemorySources): number {
  if (sources.platform === "linux") {
    const limited = cgroupAvailable((path) => sources.readText(path));
    return limited === null
      ? sources.runtimeAvailable()
      : Math.min(limited, sources.machineAvailable());
  }
  if (sources.platform === "darwin") {
    const output = sources.vmStat();
    const available = output === null ? null : vmStatAvailable(output);
    return available ?? sources.runtimeAvailable();
  }
  return sources.runtimeAvailable();
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function runVmStat(): string | null {
  try {
    return execFileSync("/usr/bin/vm_stat", [], {
      encoding: "utf8",
      timeout: 2_000,
      env: {},
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/** The real probe, for Linux (with or without a container limit), macOS and Windows. */
export function systemMemoryProbe(): MemoryProbe {
  const sources: MemorySources = {
    platform: process.platform,
    runtimeAvailable: availableMemory,
    machineAvailable: freemem,
    readText: readTextFile,
    vmStat: runVmStat,
  };
  return { sample: () => ({ availableBytes: readAvailableMemory(sources) }) };
}
