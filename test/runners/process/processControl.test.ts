import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { processRemover } from "../../../src/core/processRemover.js";
import type { ResourceRecord as StoredResource } from "../../../src/core/resources.js";
import type { ResourceRecord } from "../../../src/core/types.js";
import { RUN_MARKER_ENV, isRunMarker } from "../../../src/runners/process/marker.js";
import {
  createProcessControl,
  environHasMarker,
  startTicksOfStat,
} from "../../../src/runners/process/processControl.js";
import type { ProcFs } from "../../../src/runners/process/processControl.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import { withTrackedProcess } from "../../../src/runners/process/tracked.js";
import { createTreeKiller } from "../../../src/runners/process/tree.js";
import type { Exec, TreeKiller } from "../../../src/runners/process/tree.js";
import { launcherMarkerToken, wrapInWindowsJob } from "../../../src/runners/process/windowsJob.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import { assertAllGone, childSpec, noteStarted, watch } from "./support.js";

const MARKER = "0b6f1c1e-7a52-4c1d-9f0e-3a5d2b7c8e91";
const OTHER = "ffffffff-7a52-4c1d-9f0e-3a5d2b7c8e91";

function procFs(files: Record<string, string>): ProcFs {
  return {
    readText: (file) => Promise.resolve(files[file] ?? null),
    list: () =>
      Promise.resolve([
        ...new Set(Object.keys(files).map((file) => file.split("/")[2] ?? "")),
        "self",
        "cpuinfo",
      ]),
  };
}

const stat = (pid: number, ticks: number, state = "S", name = "node"): string =>
  `${String(pid)} (${name}) ${state} 1 ${String(pid)} ${String(pid)} 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 7 0 ${String(ticks)} 1000 200 18446744073709551615`;

/** A ledger row as the store hands it to a remover. */
function stored(
  row: ResourceRecord,
  change: { locator?: string; generation?: string | null } = {},
): StoredResource {
  const generation = change.generation === null ? undefined : (change.generation ?? row.generation);
  return {
    id: row.id,
    kind: row.kind,
    locator: change.locator ?? row.locator,
    host: row.host,
    owner: row.owner,
    holder: null,
    dependsOn: null,
    state: row.state,
    version: 1,
    sizeBytes: null,
    createdAt: row.createdAt,
    expiresAt: new Date(row.createdAt.getTime() + 60_000),
    lastUsedAt: row.createdAt,
    updatedAt: row.createdAt,
    releasedAt: row.releasedAt,
    attempts: 0,
    error: null,
    meta: {},
    ...(generation === undefined ? {} : { generation }),
    ...(row.marker === undefined ? {} : { marker: row.marker }),
  };
}

const noKill: TreeKiller = {
  killTree: () => Promise.resolve(true),
  isAlive: () => true,
  killGroup: () => Promise.resolve(),
  killPids: () => Promise.resolve(),
  list: () => Promise.resolve([]),
};
const noExec: Exec = () => Promise.resolve({ code: 1, stdout: "" });

describe("process control parsers", () => {
  it("reads the start time after the last parenthesis of the command name", () => {
    assert.equal(startTicksOfStat(stat(4242, 987654)), "987654");
    assert.equal(startTicksOfStat(stat(4242, 987654, "S", "odd) name (x")), "987654");
  });

  it("treats a zombie as no process, and text nobody understands as no answer", () => {
    assert.equal(startTicksOfStat(stat(4242, 987654, "Z")), null);
    assert.throws(() => startTicksOfStat("garbage"), /could not be read/u);
    assert.throws(() => startTicksOfStat(""), /could not be read/u);
  });

  it("matches a marker only as a whole environment entry", () => {
    const environ = `PATH=/usr/bin\0${RUN_MARKER_ENV}=${MARKER}\0NOTE=${RUN_MARKER_ENV}=${OTHER}\0`;
    assert.equal(environHasMarker(environ, MARKER), true);
    assert.equal(environHasMarker(environ, OTHER), false);
    assert.equal(environHasMarker(environ, MARKER.slice(0, 20)), false);
  });

  it("accepts only well-formed markers", () => {
    assert.equal(isRunMarker(MARKER), true);
    for (const bad of ["", "short", "has space-0000", "semi;colon-0000", "a".repeat(65)]) {
      assert.equal(isRunMarker(bad), false, bad);
    }
  });
});

describe("process control (Linux rules, scripted /proc)", () => {
  const files = {
    "/proc/4242/stat": stat(4242, 1000),
    "/proc/4242/environ": `${RUN_MARKER_ENV}=${MARKER}\0`,
    "/proc/4243/stat": stat(4243, 1005),
    "/proc/4243/environ": `${RUN_MARKER_ENV}=${MARKER}\0`,
    "/proc/5000/stat": stat(5000, 2000),
    "/proc/5000/environ": `${RUN_MARKER_ENV}=${OTHER}\0`,
    "/proc/6000/stat": stat(6000, 3000, "Z"),
    "/proc/6000/environ": `${RUN_MARKER_ENV}=${MARKER}\0`,
  };
  const control = createProcessControl({
    killer: noKill,
    platform: "linux",
    exec: noExec,
    procFs: procFs(files),
  });

  it("never takes a process it cannot read for one that is gone", async () => {
    const failing = (code: string, only: RegExp): ProcFs => {
      const real = procFs(files);
      const refuse = () => Promise.reject(Object.assign(new Error(code), { code }));
      return {
        readText: (file) => (only.test(file) ? refuse() : real.readText(file)),
        list: (dir) => (only.test(dir) ? refuse() : real.list(dir)),
      };
    };
    const over = (fs: ProcFs, killer = noKill) =>
      createProcessControl({ killer, platform: "linux", exec: noExec, procFs: fs });
    const row = stored(
      await new MemoryResourceTracker().register({
        ...{
          kind: "process",
          locator: "4242",
          host: "h1",
          owner: { kind: "job", id: "job-1" },
          marker: MARKER,
        },
        ...{ generation: "ticks:1000" },
      }),
    );
    for (const code of ["EMFILE", "EACCES", "EIO"]) {
      const control = over(failing(code, /4242\/stat$/u));
      await assert.rejects(control.inspect(4242), /could not be read/u);
      await assert.rejects(processRemover(control)(row), /could not be read/u);
      await assert.rejects(control.findByMarker(MARKER), /could not be read/u);
    }
    await assert.rejects(over(failing("EMFILE", /^\/proc$/u)).findByMarker(MARKER));
    await assert.rejects(over(failing("EMFILE", /4242\/environ$/u)).findByMarker(MARKER));
    const foreign = await over(failing("EACCES", /5000\/environ$/u)).findByMarker(MARKER);
    assert.deepEqual(
      foreign.map(({ pid }) => pid),
      [4242, 4243],
      "a process of another account does not hide ours",
    );

    // Killed, and then it cannot be read whether it is gone.
    let killed = false;
    const real = procFs(files);
    const after: ProcFs = {
      ...real,
      readText: (file) => (killed ? failing("EIO", /./u).readText(file) : real.readText(file)),
    };
    const killer = { ...noKill, killTree: () => Promise.resolve((killed = true)) };
    await assert.rejects(processRemover(over(after, killer))(row), /could not be read/u);
    assert.equal(killed, true);
  });

  it("reads a few processes at a time, and every one of them", async () => {
    const many: Record<string, string> = {};
    for (let pid = 7000; pid < 7500; pid += 1) {
      many[`/proc/${String(pid)}/stat`] = stat(pid, pid);
      many[`/proc/${String(pid)}/environ`] =
        `${RUN_MARKER_ENV}=${[7000, 7031, 7032, 7499].includes(pid) ? MARKER : OTHER}\0`;
    }
    const real = procFs(many);
    let open = 0;
    let most = 0;
    const counted: ProcFs = {
      ...real,
      readText: async (file) => {
        open += 1;
        most = Math.max(most, open);
        await new Promise((resolve) => setImmediate(resolve));
        open -= 1;
        return real.readText(file);
      },
    };
    const found = await createProcessControl({
      ...{ killer: noKill, platform: "linux", exec: noExec, procFs: counted },
    }).findByMarker(MARKER);
    assert.deepEqual(
      found.map(({ pid }) => pid),
      [7000, 7031, 7032, 7499],
    );
    assert.ok(most <= 32, `${String(most)} files were open at once`);
  });

  it("reports a stable generation for a live pid and null for none", async () => {
    assert.deepEqual(await control.inspect(4242), { pid: 4242, generation: "ticks:1000" });
    assert.equal(await control.inspect(9999), null);
    assert.equal(await control.inspect(6000), null, "a zombie is not a live process");
    assert.equal(await control.inspect(1), null);
    assert.equal(await control.inspect(-4242), null);
  });

  it("finds every live process carrying the marker, and nothing for a malformed one", async () => {
    const found = await control.findByMarker(MARKER);
    assert.deepEqual(found.map((identity) => identity.pid).sort(), [4242, 4243]);
    assert.deepEqual(await control.findByMarker("x; rm -rf"), []);
  });

  it("parses launcher pid:start output and drops a reused pid", async () => {
    const control = createProcessControl({
      killer: noKill,
      platform: "linux",
      exec: noExec,
      procFs: procFs({
        "/proc/4242/stat": stat(4242, 1000),
        "/proc/4243/stat": stat(4243, 1005),
      }),
      runAs: { call: () => Promise.resolve({ code: 0, stdout: "4242:1000\n4243:9\n" }) },
    });
    assert.deepEqual(await control.findByMarker(MARKER), [{ pid: 4242, generation: "ticks:1000" }]);
    const malformed = createProcessControl({
      killer: noKill,
      platform: "linux",
      exec: noExec,
      procFs: procFs({}),
      runAs: { call: () => Promise.resolve({ code: 0, stdout: "unparseable\n" }) },
    });
    await assert.rejects(malformed.findByMarker(MARKER), /could not be listed/u);
  });
});

describe("process control (Windows rules, scripted tools)", () => {
  it("finds a launcher by the marker in its command line", async () => {
    const wrapped = wrapInWindowsJob(
      { file: "w.exe", args: [], verbatim: false, env: { [RUN_MARKER_ENV]: MARKER } },
      { SystemRoot: "C:\\Windows" },
      { nonce: "n", mode: "required" },
    );
    const commandLine = `powershell.exe ${wrapped.args.join(" ")}`;
    assert.ok(commandLine.includes(launcherMarkerToken(MARKER)), "the launcher carries the token");
    assert.ok(!commandLine.includes(launcherMarkerToken(OTHER)));

    const exec: Exec = (_file, args) => {
      const script = args.at(-1) ?? "";
      if (script.includes("Win32_Process")) {
        return Promise.resolve({
          code: 0,
          stdout: `4242 ${commandLine}\r\n5000 powershell.exe -File other.ps1\r\n`,
        });
      }
      return Promise.resolve(
        script.includes("-eq 4242)")
          ? { code: 0, stdout: "133801234567890000\r\n" }
          : { code: 0, stdout: "gone\r\n" },
      );
    };
    const control = createProcessControl({ killer: noKill, platform: "win32", exec });
    assert.deepEqual(await control.findByMarker(MARKER), [
      { pid: 4242, generation: "filetime:133801234567890000" },
    ]);
    assert.deepEqual(await control.findByMarker(OTHER), []);
    assert.equal(await control.inspect(5000), null);
  });

  it("never takes a failed look for a process that is gone", async () => {
    const row = { locator: "4242", generation: "filetime:1", marker: MARKER } as Parameters<
      ReturnType<typeof processRemover>
    >[0];
    for (const answer of [
      { code: null, stdout: "" },
      { code: 1, stdout: "" },
      { code: 0, stdout: "unreadable\r\n" },
    ]) {
      const exec: Exec = () => Promise.resolve(answer);
      const control = createProcessControl({ killer: noKill, platform: "win32", exec });
      await assert.rejects(control.inspect(4242), /could not be read/u);
      await assert.rejects(processRemover(control)(row), /could not be read/u);
      if (answer.code === 0) continue;
      await assert.rejects(control.findByMarker(MARKER), /could not be listed/u);
    }
  });

  it("ends a root that taskkill left, only while the id is still the same process", async () => {
    for (const reused of [false, true]) {
      let looks = 0;
      const ended: number[] = [];
      const exec: Exec = () => {
        looks += 1;
        return Promise.resolve({ code: 0, stdout: looks > 1 && reused ? "200\r\n" : "100\r\n" });
      };
      const control = createProcessControl({
        killer: { ...noKill, killTree: () => Promise.resolve(false) },
        platform: "win32",
        exec,
        endProcess: (pid) => void ended.push(pid),
      });
      await control.killTree(4242);
      assert.deepEqual(ended, reused ? [] : [4242]);
    }
  });
});

describe("process control with a real child", () => {
  const killer = createTreeKiller({ termGraceMs: 300 });
  const host = createNodeProcessHost({ killer });
  const control = createProcessControl({ killer });
  const supported = process.platform === "linux" || process.platform === "win32";

  it("lets the janitor's remover kill an orphan by generation or by marker, never a reused pid", async () => {
    const ledger = new MemoryResourceTracker();
    const deps = {
      host,
      ledger,
      hostName: "worker-a",
      inspect: (pid: number) => control.inspect(pid),
    };
    const pids: number[] = [];
    const remove = processRemover(control);
    const rowOf = (): ResourceRecord => {
      const row = ledger.rows.get(`res-${String(ledger.rows.size)}`);
      assert.ok(row !== undefined);
      return row;
    };

    // 1. A reused pid (another generation) is left alone; the right generation is killed.
    await withTrackedProcess(
      deps,
      childSpec("sleep"),
      { owner: { kind: "run", id: "r1" } },
      async (child) => {
        const pid = child.pid ?? 0;
        pids.push(noteStarted(pid));
        await watch(child).line(/^ready$/u);
        const row = rowOf();
        assert.equal(row.locator, String(pid));
        assert.deepEqual(await control.inspect(pid), { pid, generation: row.generation });

        const stranger = await remove(stored(row, { generation: "ticks:1" }));
        assert.deepEqual(stranger, {
          removed: true,
          note: "left alone: the process id was reused by another process",
        });
        assert.equal(host.isAlive(pid), true);

        assert.deepEqual(await remove(stored(row)), { removed: true, note: "killed" });
        await child.exited;
        await assertAllGone((p) => host.isAlive(p), [pid]);
      },
    );

    // 2. The creator "died" before attaching the pid: the row has only its marker.
    if (!supported) return;
    await withTrackedProcess(
      deps,
      childSpec("sleep"),
      { owner: { kind: "run", id: "r2" } },
      async (child) => {
        const pid = child.pid ?? 0;
        pids.push(noteStarted(pid));
        await watch(child).line(/^ready$/u);
        const row = rowOf();
        assert.ok(isRunMarker(row.marker ?? ""));
        const found = await control.findByMarker(row.marker ?? "");
        assert.ok(
          found.some((identity) => identity.pid === pid),
          "the child is found by its marker",
        );

        const outcome = await remove(stored(row, { locator: "", generation: null }));
        assert.deepEqual(outcome, { removed: true, note: "found by marker and killed" });
        await child.exited;
        await assertAllGone((p) => host.isAlive(p), [pid]);
      },
    );
    assert.deepEqual(host.activePids(), []);
    assert.deepEqual(ledger.active(), []);
  });
});
