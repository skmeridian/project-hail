import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cgroupAvailable,
  readAvailableMemory,
  systemMemoryProbe,
  vmStatAvailable,
} from "../../src/core/memoryProbe.js";
import type { MemorySources } from "../../src/core/memoryProbe.js";

const MIB = 1024 ** 2;

const files =
  (content: Readonly<Record<string, string>>) =>
  (path: string): string | null =>
    content[path] ?? null;

const group = (dir: string, max: string, current: number, inactive: number) => ({
  [`${dir}/memory.max`]: `${max}\n`,
  [`${dir}/memory.current`]: `${String(current)}\n`,
  [`${dir}/memory.stat`]: `anon 1\nfile 2\ninactive_file ${String(inactive)}\nactive_file 3\n`,
});

function sources(over: Partial<MemorySources>): MemorySources {
  return {
    platform: "linux",
    runtimeAvailable: () => 100 * MIB,
    machineAvailable: () => 9000 * MIB,
    readText: () => null,
    vmStat: () => null,
    ...over,
  };
}

describe("cgroupAvailable", () => {
  it("does not count file cache as used memory", () => {
    const read = files({
      "/proc/self/cgroup": "0::/\n",
      ...group("/sys/fs/cgroup", String(2048 * MIB), 1600 * MIB, 1500 * MIB),
    });
    assert.equal(cgroupAvailable(read), 1948 * MIB);
  });

  it("applies the tightest limit of the group and the groups above it", () => {
    const read = files({
      "/proc/self/cgroup": "0::/system.slice/worker.service\n",
      ...group("/sys/fs/cgroup/system.slice/worker.service", String(4096 * MIB), 1024 * MIB, 0),
      ...group("/sys/fs/cgroup/system.slice", String(2048 * MIB), 1536 * MIB, 0),
    });
    assert.equal(cgroupAvailable(read), 512 * MIB);
  });

  it("is null without a limit and without version 2 control groups", () => {
    const unlimited = files({
      "/proc/self/cgroup": "0::/user\n",
      ...group("/sys/fs/cgroup/user", "max", MIB, 0),
    });
    assert.equal(cgroupAvailable(unlimited), null);
    assert.equal(cgroupAvailable(files({ "/proc/self/cgroup": "5:memory:/x\n" })), null);
    assert.equal(
      cgroupAvailable(() => null),
      null,
    );
  });
});

describe("vmStatAvailable", () => {
  const output = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                                1000.",
    "Pages active:                             90000.",
    "Pages inactive:                           20000.",
    "Pages speculative:                          500.",
    "Pages wired down:                         40000.",
  ].join("\r\n");

  it("counts free, inactive and speculative pages", () => {
    assert.equal(vmStatAvailable(output), 21_500 * 16_384);
  });

  it("is null for anything it cannot read in full", () => {
    assert.equal(vmStatAvailable(""), null);
    assert.equal(vmStatAvailable(output.replace("Pages inactive:", "Pages idle:")), null);
  });
});

describe("readAvailableMemory", () => {
  it("on Linux takes the smaller of the container limit and the machine", () => {
    const readText = files({
      "/proc/self/cgroup": "0::/\n",
      ...group("/sys/fs/cgroup", String(4096 * MIB), 0, 0),
    });
    assert.equal(readAvailableMemory(sources({ readText })), 4096 * MIB);
    const crowded = sources({ readText, machineAvailable: () => 700 * MIB });
    assert.equal(readAvailableMemory(crowded), 700 * MIB);
  });

  it("falls back to the runtime's figure where nothing better is known", () => {
    for (const platform of ["linux", "darwin", "win32"]) {
      assert.equal(readAvailableMemory(sources({ platform })), 100 * MIB);
    }
  });

  it("reads a plausible figure on this platform", () => {
    const { availableBytes } = systemMemoryProbe().sample();
    assert.ok(Number.isFinite(availableBytes) && availableBytes > 0);
  });
});
