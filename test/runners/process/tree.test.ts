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

  it("ends the root itself when taskkill fails, but never a stranger", async () => {
    // 1 and null: a member could not be ended, or taskkill did not answer. 128: no such process.
    for (const [code, killed] of [
      [1, true],
      [null, true],
      [128, false],
    ] as const) {
      const alive = new Set([4242]);
      const { sent, signal } = signals(alive, (target, sig) => {
        if (sig === "SIGKILL") alive.delete(target);
      });
      const exec: Exec = () => Promise.resolve({ code, stdout: "" });
      const killer = createTreeKiller({ platform: "win32", exec, signal, ...instant });
      assert.equal(await killer.killTree(4242), killed);
      assert.deepEqual(sent, killed ? ["4242:SIGKILL"] : []);
    }
  });

  it("says false, in a bounded time, when nothing ends the root", async () => {
    const { sent, signal } = signals(new Set([4242]));
    const exec: Exec = () => Promise.resolve({ code: 1, stdout: "" });
    const now = jumpingClock();
    const killer = createTreeKiller({ platform: "win32", exec, signal, now, ...instant });
    assert.equal(await killer.killTree(4242), false);
    assert.deepEqual(sent, ["4242:SIGKILL"]);
  });

  it("does not signal an id that is taken again after taskkill succeeded", async () => {
    const { sent, signal } = signals(new Set([4242]));
    const exec: Exec = () => Promise.resolve({ code: 0, stdout: "" });
    const now = jumpingClock();
    const killer = createTreeKiller({ platform: "win32", exec, signal, now, ...instant });
    assert.equal(await killer.killTree(4242), true);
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

  it("reads the Windows listing, with a missing start time as unknown", () => {
    // 638_396_640_000_000_000 ticks is 2024-01-01T00:00:00Z.
    const text = "4 0\r\n4242 812 638396640000000000\r\nbanner text\r\n";
    assert.deepEqual(parseWindowsTable(text), [
      { pid: 4, ppid: 0, startedAtMs: null },
      { pid: 4242, ppid: 812, startedAtMs: Date.UTC(2024, 0, 1) },
    ]);
  });
});
