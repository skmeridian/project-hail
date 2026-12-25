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

/** A non-negative whole number, or null: `max` (no limit) and anything unexpected are null. */
function wholeNumber(text: string | null | undefined): number | null {
  const trimmed = text?.trim() ?? "";
  return /^[0-9]+$/u.test(trimmed) ? Number(trimmed) : null;
}

/** Where one version of control groups keeps the memory figures of a group. */
interface CgroupFiles {
  readonly root: string;
  readonly limit: string;
  readonly used: string;
  /** Matches the inactive file cache in `memory.stat`. */
  readonly inactiveFile: RegExp;
}

const CGROUP_V2: CgroupFiles = {
  root: "/sys/fs/cgroup",
  limit: "memory.max",
  used: "memory.current",
  inactiveFile: /^inactive_file ([0-9]+)$/mu,
};

const CGROUP_V1: CgroupFiles = {
  root: "/sys/fs/cgroup/memory",
  limit: "memory.limit_in_bytes",
  used: "memory.usage_in_bytes",
  // `total_` includes the groups below, as the usage figure does.
  inactiveFile: /^total_inactive_file ([0-9]+)$/mu,
};

/** Version 1 has no word for "no limit": it reports a number close to 2^63. */
const NO_LIMIT = 2 ** 60;

/** The tightest memory left in `path` and every group above it, or null when none has a readable limit. */
function leftInGroups(
  files: CgroupFiles,
  path: string,
  readText: (path: string) => string | null,
): number | null {
  let tightest: number | null = null;
  for (let group = posix.normalize(path); ; group = posix.dirname(group)) {
    const dir = posix.join(files.root, group);
    const limit = wholeNumber(readText(posix.join(dir, files.limit)));
    const used = wholeNumber(readText(posix.join(dir, files.used)));
    if (limit !== null && limit < NO_LIMIT && used !== null) {
      const stat = readText(posix.join(dir, "memory.stat")) ?? "";
      const cache = wholeNumber(files.inactiveFile.exec(stat)?.[1]) ?? 0;
      const left = Math.max(0, limit - Math.max(0, used - cache));
      tightest = tightest === null ? left : Math.min(tightest, left);
    }
    if (group === "/" || group === ".") return tightest;
  }
}

/**
 * Memory left under the control-group limits that apply to this process, or
 * null when there is none that can be read. The process's own group and
 * every group above it are checked, because a limit on a parent binds just
 * as hard; the tightest one wins. Both versions of control groups are read:
 * a host may mount version 1 for memory and version 2 beside it.
 *
 * The kernel counts file cache against the limit but gives it back before it
 * runs out, so inactive cache is added back. A checkout or a dependency
 * install fills that cache, and a container would otherwise look full for as
 * long as it lives.
 */
export function cgroupAvailable(readText: (path: string) => string | null): number | null {
  const found: number[] = [];
  for (const entry of readText("/proc/self/cgroup")?.split(/\r?\n/u) ?? []) {
    // `<hierarchy>:<controllers>:<path>`; version 2 is `0::<path>`.
    const [, hierarchy, controllers = "", path = ""] =
      /^([0-9]+):([^:]*):(\/.*)$/u.exec(entry) ?? [];
    let files: CgroupFiles;
    if (hierarchy === "0" && controllers === "") files = CGROUP_V2;
    else if (controllers.split(",").includes("memory")) files = CGROUP_V1;
    else continue;
    const left = leftInGroups(files, path, readText);
    if (left !== null) found.push(left);
  }
  return found.length === 0 ? null : Math.min(...found);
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
