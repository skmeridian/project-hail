import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createTreeKiller,
  parsePsTable,
  parseWindowsTable,
} from "../../../src/runners/process/tree.js";
import type { Exec, SignalFn } from "../../../src/runners/process/tree.js";

/** A scripted signal function: `alive` holds the targets that exist; `onSignal` may change it. */
function signals(alive: Set<number>, onSignal?: (target: number, sig: string | 0) => void) {
  const sent: string[] = [];
  const signal: SignalFn = (target, sig) => {
    if (!alive.has(target)) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    if (sig !== 0) sent.push(`${String(target)}:${sig}`);
    onSignal?.(target, sig);
  };
  return { sent, signal };
}

const instant = { sleep: () => Promise.resolve() };
/** A clock that jumps a second each time it is read, so every wait runs out at once. */
function jumpingClock(): () => number {
  let at = 0;
  return () => (at += 1_000);
}

describe("tree killer (POSIX sequence)", () => {
  it("signals the process group politely and stops when it is gone", async () => {
    const alive = new Set([-4242]);
    const { sent, signal } = signals(alive, (target, sig) => {
      if (sig === "SIGTERM") alive.delete(target);
    });
    const killer = createTreeKiller({ platform: "linux", signal, ...instant });
    assert.equal(await killer.killTree(4242), true);
    assert.deepEqual(sent, ["-4242:SIGTERM"]);
  });

  it("escalates to SIGKILL when the group outlives the grace period", async () => {
    const alive = new Set([-4242]);
    const { sent, signal } = signals(alive, (target, sig) => {
      if (sig === "SIGKILL") alive.delete(target);
    });
    const killer = createTreeKiller({ platform: "linux", signal, ...instant, now: jumpingClock() });
    assert.equal(await killer.killTree(4242), true);
    assert.deepEqual(sent, ["-4242:SIGTERM", "-4242:SIGKILL"]);
  });

  it("falls back to the single process when it leads no group", async () => {
    const alive = new Set([4242]);
    const { sent, signal } = signals(alive, (target) => alive.delete(target));
    const killer = createTreeKiller({ platform: "linux", signal, ...instant });
    assert.equal(await killer.killTree(4242), true);
    assert.deepEqual(sent, ["4242:SIGTERM"]);
  });

  it("resolves false when there is nothing to kill", async () => {
    const { signal } = signals(new Set());
    const killer = createTreeKiller({ platform: "linux", signal, ...instant });
    assert.equal(await killer.killTree(4242), false);
    assert.equal(killer.isAlive(4242), false);
  });

  it("never signals pid 0, pid 1, a negative id, a fraction or itself", async () => {
    const everything = new Set([0, 1, -1, -7, 7, process.pid, -process.pid]);
    const { sent, signal } = signals(everything);
    const killer = createTreeKiller({ platform: "linux", signal, ...instant });
    for (const pid of [0, 1, -7, 1.5, Number.NaN, process.pid]) {
      assert.equal(await killer.killTree(pid), false);
      assert.equal(killer.isAlive(pid), false);
      await killer.killGroup(pid);
      await killer.killPids([pid]);
    }
    assert.deepEqual(sent, []);
  });

  it("treats a process it may not signal as alive", () => {
    const signal: SignalFn = () => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    };
    assert.equal(createTreeKiller({ platform: "linux", signal }).isAlive(4242), true);
  });
});

describe("tree killer (Windows sequence)", () => {
  it("uses taskkill with /T /F and numbers only", async () => {
    const alive = new Set([4242]);
    const calls: string[] = [];
    const exec: Exec = (file, args) => {
      calls.push([file, ...args].join(" "));
      alive.clear();
      return Promise.resolve({ code: 0, stdout: "" });
    };
    const { signal } = signals(alive);
    const killer = createTreeKiller({ platform: "win32", exec, signal, ...instant });
    assert.equal(await killer.killTree(4242), true);
    assert.equal(await killer.killTree(4242), false, "already gone");
    assert.deepEqual(calls, ["taskkill /PID 4242 /T /F"]);
  });

  it("says false, in a bounded time, when taskkill fails, and does nothing more by id", async () => {
    const { sent, signal } = signals(new Set([4242]));
    const exec: Exec = () => Promise.resolve({ code: 1, stdout: "" });
    const now = jumpingClock();
    const killer = createTreeKiller({ platform: "win32", exec, signal, now, ...instant });
    assert.equal(await killer.killTree(4242), false);
    assert.deepEqual(sent, []);
  });
});

describe("process table parsers", () => {
  it("reads ps output with LF or CRLF and every elapsed-time form", () => {
    const now = 10 * 24 * 3_600_000;
    const text =
      "    1     0 2-03:04:05\r\n  812     1    01:02:03\n 4242   812       00:07\nnoise\n";
    assert.deepEqual(parsePsTable(text, now), [
      { pid: 1, ppid: 0, startedAtMs: now - (((2 * 24 + 3) * 60 + 4) * 60 + 5) * 1000 },
      { pid: 812, ppid: 1, startedAtMs: now - ((1 * 60 + 2) * 60 + 3) * 1000 },
      { pid: 4242, ppid: 812, startedAtMs: now - 7_000 },
    ]);
  });

  it("reads the processor time on Linux, macOS and Windows", () => {
    const [linux, mac, none] = parsePsTable(
      "1 0 00:07 1-00:00:02\n2 1 00:07 1:02.50\n3 1 00:07 -",
      0,
    );
    assert.deepEqual([linux?.cpuMs, mac?.cpuMs, none?.cpuMs], [86_402_000, 62_500, undefined]);
    const rows = parseWindowsTable("4 0 c\r\n5 4 638396640000000000 c25000000\r\n6 4 c10000\r\n");
    assert.deepEqual(rows, [
      { pid: 4, ppid: 0, startedAtMs: null },
      { pid: 5, ppid: 4, startedAtMs: Date.UTC(2024, 0, 1), cpuMs: 2_500 },
      { pid: 6, ppid: 4, startedAtMs: null, cpuMs: 1 },
    ]);
  });

  it("reads the name of a program, never its path", () => {
    const text =
      "1 0 00:07 0:00.10 /Applications/Widget Tool.app/Contents/widget tool\n2 1 00:07 00:00:01 kworker/0:1\r\n";
    const names = parsePsTable(text, 0).map(({ name }) => name);
    assert.deepEqual(names, ["widget tool", "kworker/0:1"]);
    const rows = parseWindowsTable(
      "4 0  c Widget Tool.exe\r\n5 4 638396640000000000 c10000 a.exe\r\n",
    );
    assert.deepEqual(rows, [
      { pid: 4, ppid: 0, startedAtMs: null, name: "Widget Tool.exe" },
      { pid: 5, ppid: 4, startedAtMs: Date.UTC(2024, 0, 1), cpuMs: 1, name: "a.exe" },
    ]);
  });

  it("reads the Windows listing, with a missing start time as unknown", () => {
    // 638_396_640_000_000_000 ticks is 2024-01-01T00:00:00Z.
    const text = "4 0\r\n4242 812 638396640000000000\r\nbanner text\r\n";
    assert.deepEqual(parseWindowsTable(text), [
      { pid: 4, ppid: 0, startedAtMs: null },
      { pid: 4242, ppid: 812, startedAtMs: Date.UTC(2024, 0, 1) },
    ]);
  });
});
