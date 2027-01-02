import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { RUN_MARKER_ENV } from "../../../src/runners/process/marker.js";
import { callRunAs } from "../../../src/runners/process/runAsCall.js";
import {
  accountFromPasswd,
  controlGroupOf,
  databaseTarget,
  encodeFrame,
  formatRunAsProcess,
  homeFromPasswd,
  isRunUser,
  mayBeOfRun,
  noNewPrivilegesSentence,
  parseFrame,
  parseProbeReport,
  parseRunAsProcess,
  postgresStartup,
  runAsRefusal,
  sudoArgv,
  sudoersRule,
  zombieHasLiveThreads,
  windowsMountPoints,
  windowsInterop,
} from "../../../src/runners/process/runAs.js";
import type { RunAsFrame } from "../../../src/runners/process/runAs.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const launcher = path.join(root, "src/runners/process/runAsLauncher.ts");
const linux = process.platform === "linux";

function testCgroup(): string | null {
  return controlGroupOf(readFileSync("/proc/self/cgroup", "utf8"));
}

/**
 * This account may have programs that nobody can inspect, as a CI runner has.
 * The launcher then says so after it ended everything it could find.
 */
function assertReaped(code: number | null, stderr: readonly Buffer[]): void {
  if (code === 1) assert.match(textOf(stderr), /cleanup not proven/u);
  else assert.equal(code, 0, textOf(stderr));
}

describe("run_as rules", () => {
  it("round trips the launcher's pid and start-time line and rejects malformed lines", () => {
    const line = formatRunAsProcess(4242, "987654");
    assert.equal(line, "4242:987654");
    assert.deepEqual(parseRunAsProcess(line), { pid: 4242, start: "987654" });
    for (const bad of ["4242", "4242:abc", "4242:1 extra", "1:3", ""]) {
      assert.throws(() => parseRunAsProcess(bad));
    }
  });

  it("counts a process nobody can inspect unless it cannot be of the run", () => {
    const service = "/system.slice/system-hail.slice/hail-worker@agent.service";
    const login = "/user.slice/user-1500.slice";
    const of = (group: string | null, over: object = {}) =>
      mayBeOfRun({
        ...{ group, start: "500", ownGroup: service, uid: 1500, openScope: false, since: null },
        ...over,
      });
    assert.equal(of(service), true);
    assert.equal(of(`${service}/child`), true);
    assert.equal(of(`${service}-other`), false);
    assert.equal(of(null), true);
    assert.equal(of(login, { ownGroup: null }), true);
    const manager = `${login}/user@1500.service/init.scope`;
    for (const group of [manager, `${login}/session-4.scope`]) {
      assert.equal(of(group), false, "a person is logged in");
      assert.equal(of(group, { openScope: true }), true);
    }
    assert.equal(of("/system.slice/docker-1.scope", { openScope: true }), false);
    // Older than the run, so not of the run. Compared as numbers, not as text.
    assert.equal(of(service, { since: "1000" }), false);
    assert.equal(of(service, { since: "500" }), true);
  });

  it("keeps a zombie with live threads eligible for cleanup", () => {
    assert.equal(zombieHasLiveThreads("Z", 2), true);
    assert.equal(zombieHasLiveThreads("Z", 1), false);
    assert.equal(zombieHasLiveThreads("S", 2), false);
    assert.equal(zombieHasLiveThreads("Z", null), false);
  });
  it("selects Windows mounts and ignores only the read-only WSL driver share", () => {
    const mounts = [
      "drivers /usr/lib/wsl/drivers 9p ro,nosuid,nodev,noatime,aname=drivers;fmask=222 0 0",
      "C:\\ /mnt/c drvfs rw,relatime 0 0",
      "drivers /usr/lib/wsl/drivers 9p rw,nosuid,aname=drivers 0 0",
      "share /mnt/windows\\040files 9p rw,aname=share 0 0",
    ].join("\n");
    assert.deepEqual(windowsMountPoints(mounts), [
      "/mnt/c",
      "/usr/lib/wsl/drivers",
      "/mnt/windows files",
    ]);
  });

  it("treats an unknown sudo rule as a refusal with a check command", () => {
    assert.match(
      runAsRefusal({
        readable: [],
        db: "skipped",
        workRoot: "ready",
        protectedHardlinks: true,
        sudoRule: "unknown",
      }) ?? "",
      /As the agent user.*sudo -n -l/u,
    );
  });
  it(
    "resolves at the call timeout even when the child does not exit",
    { skip: process.platform === "win32" ? "uses a POSIX executable test double" : false },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "hail-call-timeout-"));
      const sleeper = path.join(dir, "sleep");
      try {
        writeFileSync(sleeper, "#!/bin/sh\nsleep 10\n", { mode: 0o700 });
        const result = await callRunAs({
          user: "hail-agent",
          sudo: sleeper,
          nodePath: "/usr/bin/node",
          launcherPath: "/opt/hail/launcher.js",
          timeoutMs: 25,
          frame: { op: "find", marker: "run-as-test", workerCgroup: testCgroup() },
        });
        assert.equal(result.code, null);
        assert.equal(result.timedOut, true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("builds a sudo argv that carries no environment value", () => {
    const secret = "s3cret-value";
    const argv = sudoArgv(
      "hail-agent",
      "/usr/bin/node",
      "/opt/hail/dist/runners/process/runAsLauncher.js",
    );
    assert.deepEqual(argv, [
      "sudo",
      "-n",
      "-u",
      "hail-agent",
      "--",
      "/usr/bin/node",
      "/opt/hail/dist/runners/process/runAsLauncher.js",
    ]);
    assert.equal(argv.join(" ").includes(secret), false);
    assert.equal(
      sudoersRule(
        "hail",
        "hail-agent",
        "/usr/bin/node",
        "/opt/hail/dist/runners/process/runAsLauncher.js",
      ),
      "hail ALL=(hail-agent) NOPASSWD: /usr/bin/node /opt/hail/dist/runners/process/runAsLauncher.js",
    );
    assert.equal(sudoersRule("Hail", "hail-agent", "/usr/bin/node", "/opt/hail/x y.js"), null);
    assert.equal(isRunUser("-root"), false);
  });

  it("round-trips a frame and drops the database password", () => {
    const frame: RunAsFrame = {
      op: "run",
      command: "/bin/true",
      args: [],
      cwd: "/tmp",
      env: [["SECRET_TOKEN", "s3cret-value"]],
      marker: "run-marker-1",
      nonce: "00000000-0000-4000-8000-000000000000",
    };
    const back = parseFrame(encodeFrame(frame).subarray(4).toString("utf8"));
    assert.deepEqual(back, frame);
    assert.equal(parseFrame('{"op":"nope"}'), null);
    const word = "x".repeat(6);
    const packet = postgresStartup({ user: "hail", database: "hail" });
    assert.equal(packet.subarray(8).toString("utf8").includes("password"), false);
    assert.ok(packet.includes(Buffer.from("user\0hail\0database\0hail\0")));
    assert.deepEqual(databaseTarget(`postgres://hail:${word}@db.example:5432/hail`), {
      host: "db.example",
      port: 5432,
      database: "hail",
      user: "hail",
    });
    assert.equal(databaseTarget(`postgres://hail:${word}@db.example/hail`)?.host, "db.example");
    assert.equal(databaseTarget(`postgres://worker:${word}@db.example/hail`)?.user, "worker");
  });

  it("reads an account from passwd text and says what a probe must change", () => {
    const passwd = "hail-agent:x:200:200::/home/hail-agent:/usr/sbin/nologin\n";
    const groups = "hailwork:x:200:hail-agent\nhail:x:201:hail\n";
    assert.equal(homeFromPasswd(passwd, "hail-agent"), "/home/hail-agent");
    assert.deepEqual(accountFromPasswd(passwd, groups, "hail-agent"), {
      uid: 200,
      gid: 200,
      gids: [200],
      home: "/home/hail-agent",
    });
    assert.equal(accountFromPasswd(passwd, groups, "missing"), null);
    assert.equal(
      runAsRefusal({
        readable: [],
        db: "unreachable",
        workRoot: "ready",
        protectedHardlinks: true,
      }),
      "the database could not be checked from the agent user after retries. Restore database reachability and authentication before starting this worker",
    );
    assert.match(
      runAsRefusal({
        readable: ["/etc/hail/app.pem"],
        db: "skipped",
        workRoot: "skipped",
        protectedHardlinks: true,
      }) ?? "",
      /0600/u,
    );
    assert.match(
      runAsRefusal({
        readable: [],
        db: "authenticated",
        workRoot: "ready",
        protectedHardlinks: true,
      }) ?? "",
      /pg_hba.conf/u,
    );
    assert.match(
      runAsRefusal({
        readable: [],
        db: "unreachable",
        workRoot: "ready",
        protectedHardlinks: false,
      }) ?? "",
      /database could not be checked/u,
    );
    assert.match(
      runAsRefusal({ readable: [], db: "skipped", workRoot: "closed", protectedHardlinks: true }) ??
        "",
      /hailwork/u,
    );
    assert.equal(
      parseProbeReport(
        '{"readable":[],"db":"challenged","workRoot":"ready","protectedHardlinks":true}',
      )?.db,
      "challenged",
    );
  });

  it("names the systemd run_as drop-in when NoNewPrivs is active", () => {
    assert.match(
      noNewPrivilegesSentence("Name:\tnode\nNoNewPrivs:\t1\n") ?? "",
      /hail-worker-run-as\.conf/u,
    );
    assert.equal(noNewPrivilegesSentence("NoNewPrivs:\t0\n"), null);
  });

  it("refuses when privileged group membership could not be read", () => {
    assert.match(
      runAsRefusal({
        readable: [],
        db: "skipped",
        workRoot: "ready",
        protectedHardlinks: true,
        groupsKnown: false,
      }) ?? "",
      /could not be checked.*\/etc\/group.*\/proc\/self\/status/u,
    );
  });
});

function textOf(chunks: readonly Buffer[]): string {
  return Buffer.concat(chunks).toString("utf8");
}

function startLauncher(cwd = root): ChildProcess {
  const child = spawn(
    process.execPath,
    ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), launcher],
    { cwd, env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin?.on("error", () => undefined);
  return child;
}

function stopped(child: ChildProcess, ms: number): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

async function environ(pid: number): Promise<string> {
  return readFile(`/proc/${String(pid)}/environ`, "utf8").catch(() => "");
}

describe("run_as launcher", { skip: !linux }, () => {
  it("runs a command and returns its status, with the secret off the command line", async () => {
    const marker = randomUUID();
    const secret = "s3cret-value";
    const child = startLauncher();
    const stderr: Buffer[] = [];
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin?.write(
      encodeFrame({
        op: "run",
        command: "/bin/sleep",
        args: ["30"],
        cwd: root,
        env: [
          ["SECRET_TOKEN", secret],
          [RUN_MARKER_ENV, marker],
        ],
        marker,
        nonce: randomUUID(),
      }),
    );
    const found = await waitFor(async () => {
      for (const name of await readdir("/proc")) {
        if (!/^\d+$/u.test(name)) continue;
        const env = await environ(Number(name));
        if (env.includes(`SECRET_TOKEN=${secret}`)) return Number(name);
      }
      return undefined;
    });
    assert.ok(found !== undefined, textOf(stderr));
    const cmdline = readFileSync(`/proc/${String(child.pid)}/cmdline`, "utf8");
    assert.equal(cmdline.includes(secret), false);
    const commandLine = readFileSync(`/proc/${String(found)}/cmdline`, "utf8");
    assert.equal(commandLine.includes(secret), false);
    child.stdin?.end();
    const code = await stopped(child, 30_000);
    if (code === null) child.kill("SIGKILL");
    assert.equal(code, 137, textOf(stderr));
    assert.equal(await alive(found), false);
  });

  it("passes a 1 MB stdin frame through the leader IPC channel", async () => {
    const marker = randomUUID();
    const payload = "x".repeat(1_000_000);
    const child = startLauncher();
    const stderr: Buffer[] = [];
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.stdin?.write(
      encodeFrame({
        op: "run",
        command: process.execPath,
        args: ["-e", "const b=require('fs').readFileSync(0);process.exit(b.length===1000000?0:12)"],
        cwd: root,
        env: [
          [RUN_MARKER_ENV, marker],
          ["PATH", process.env["PATH"] ?? "/usr/bin:/bin"],
        ],
        stdin: payload,
        marker,
        nonce: randomUUID(),
      }),
    );
    assert.equal(await stopped(child, 10_000), 0, textOf(stderr));
    await closed;
  });

  it("returns a successful command's own status", async () => {
    const child = startLauncher();
    const stderr: Buffer[] = [];
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin?.write(
      encodeFrame({
        op: "run",
        command: "/bin/true",
        args: [],
        cwd: root,
        env: [],
        marker: randomUUID(),
        nonce: randomUUID(),
      }),
    );
    const code = await stopped(child, 30_000);
    if (code === null) child.kill("SIGKILL");
    assert.equal(code, 0, textOf(stderr));
  });

  it("ends descendants that clear the marker and leave the workspace after program exit", async () => {
    const marker = randomUUID();
    // Never a folder others work in: the clean-up ends every program of this user inside it.
    const own = mkdtempSync(path.join(tmpdir(), "hail-run-own-"));
    const pidsFile = path.join(own, "pids");
    const grandchildScript = "process.chdir('/');setInterval(()=>{},1000)";
    const childScript =
      `process.chdir('/');process.env={PATH:'/usr/bin:/bin'};process.on('SIGTERM',()=>{});` +
      `const g=require('node:child_process').spawn(${JSON.stringify(process.execPath)},['-e',${JSON.stringify(grandchildScript)}],{stdio:'ignore'});` +
      `require('node:fs').writeFileSync(${JSON.stringify(pidsFile)},JSON.stringify([process.pid,g.pid]));` +
      "setInterval(()=>{},1000)";
    const script =
      `const child=require('node:child_process').spawn(${JSON.stringify(process.execPath)},['-e',${JSON.stringify(childScript)}],{stdio:'ignore'});` +
      `const fs=require('node:fs');const timer=setInterval(()=>{try{if(JSON.parse(fs.readFileSync(${JSON.stringify(pidsFile)},'utf8')).length===2){clearInterval(timer);process.exit(0)}}catch{}},10);`;
    const child = startLauncher();
    const stderr: Buffer[] = [];
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    // Left open: closing it would end the run as cancelled.
    child.stdin?.write(
      encodeFrame({
        op: "run",
        command: process.execPath,
        args: ["-e", script],
        cwd: own,
        directories: [own],
        env: [["PATH", "/usr/bin:/bin"]],
        marker,
        nonce: randomUUID(),
      }),
    );
    const code = await stopped(child, 10_000);
    assert.equal(code, 0, textOf(stderr));
    let allPids: number[] = [];
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const parsed: unknown = JSON.parse(await readFile(pidsFile, "utf8"));
        if (
          Array.isArray(parsed) &&
          parsed.length >= 2 &&
          parsed.every((value: unknown) => typeof value === "number" && Number.isInteger(value))
        ) {
          allPids = parsed as number[];
          break;
        }
      } catch {
        // The parent and child write their pid lists as they start.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(allPids.length, 2, textOf(stderr));
    for (const pid of allPids) assert.equal(await alive(pid), false, `pid ${String(pid)} survived`);
    rmSync(own, { recursive: true, force: true });
  });

  it("returns the program status when the host and launcher start inside its folder", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hail-run-cwd-"));
    try {
      const child = startLauncher(dir);
      const stderr: Buffer[] = [];
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.stdin?.end(
        encodeFrame({
          op: "run",
          command: process.execPath,
          args: ["-e", "process.exit(23)"],
          cwd: dir,
          directories: [dir],
          env: [],
          marker: randomUUID(),
          nonce: randomUUID(),
        }),
      );
      assert.equal(await stopped(child, 10_000), 23, textOf(stderr));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reaps one marker and leaves the other", async () => {
    const keep = randomUUID();
    const drop = randomUUID();
    const kept = spawn("/bin/sleep", ["30"], {
      detached: true,
      stdio: "ignore",
      env: { PATH: "/bin", [RUN_MARKER_ENV]: keep },
    });
    const dropped = spawn("/bin/sleep", ["30"], {
      detached: true,
      stdio: "ignore",
      env: { PATH: "/bin", [RUN_MARKER_ENV]: drop },
    });
    kept.unref();
    dropped.unref();
    try {
      assert.equal(await alive(kept.pid), true);
      const child = startLauncher();
      const stderr: Buffer[] = [];
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.stdin?.end(encodeFrame({ op: "reap", marker: drop, workerCgroup: testCgroup() }));
      assertReaped(await stopped(child, 30_000), stderr);
      assert.equal(await alive(dropped.pid), false);
      assert.equal(await alive(kept.pid), true);
    } finally {
      for (const pid of [kept.pid, dropped.pid]) {
        if (pid !== undefined) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
    }
  });

  it("reaps an unmarked process by its folder and leaves one outside", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hail-folder-reap-"));
    const marker = randomUUID();
    const script = `delete process.env[${JSON.stringify(RUN_MARKER_ENV)}]; setInterval(() => {}, 1000)`;
    const inside = spawn(process.execPath, ["-e", script], {
      cwd: dir,
      detached: true,
      stdio: "ignore",
      env: { PATH: process.env["PATH"] ?? "/bin" },
    });
    const outside = spawn(process.execPath, ["-e", script], {
      cwd: root,
      detached: true,
      stdio: "ignore",
      env: { PATH: process.env["PATH"] ?? "/bin" },
    });
    const otherRun = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: dir,
      detached: true,
      stdio: "ignore",
      env: { PATH: process.env["PATH"] ?? "/bin", [RUN_MARKER_ENV]: randomUUID() },
    });
    inside.unref();
    outside.unref();
    otherRun.unref();
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const child = startLauncher();
      const stderr: Buffer[] = [];
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.stdin?.end(
        encodeFrame({ op: "reap", marker, directories: [dir], workerCgroup: testCgroup() }),
      );
      assertReaped(await stopped(child, 10_000), stderr);
      assert.equal(await waitForGone(inside.pid), true);
      assert.equal(await alive(outside.pid), true);
      assert.equal(await alive(otherRun.pid), true);
    } finally {
      for (const pid of [inside.pid, outside.pid, otherRun.pid])
        if (pid !== undefined) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probes files it can see and says that it can write the work root", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hail-probe-"));
    const present = path.join(dir, "seen");
    writeFileSync(present, "x");
    try {
      const child = startLauncher();
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      child.stdin?.end(
        encodeFrame({
          op: "probe",
          paths: [present, path.join(dir, "missing")],
          writeDir: dir,
          workerCgroup: testCgroup(),
        }),
      );
      const exit = await stopped(child, 30_000);
      await closed;
      if (exit !== 0) {
        assert.equal(textOf(stdout), "");
        assert.match(textOf(stderr), /hail launcher:/u);
        return;
      }
      assert.equal(exit, 0, textOf(stderr));
      const report = parseProbeReport(textOf(stdout));
      assert.ok(
        report,
        `invalid probe report: ${JSON.stringify(textOf(stdout))} ${textOf(stderr)}`,
      );
      assert.deepEqual(report?.readable, [present], `${textOf(stdout)} ${textOf(stderr)}`);
      assert.equal(report?.db, "skipped");
      assert.equal(report?.workRoot, "writable");
      assert.equal(typeof report?.protectedHardlinks, "boolean");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens mode 000 files and folders before host cleanup", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hail-open-owned-"));
    const nested = path.join(dir, "locked");
    const file = path.join(nested, "file");
    mkdirSync(nested);
    writeFileSync(file, "x");
    // A name is bytes, and need not be valid UTF-8.
    const odd = Buffer.concat([Buffer.from(`${dir}/caf`), Buffer.from([0xe9])]);
    writeFileSync(odd, "x");
    chmodSync(odd, 0);
    chmodSync(file, 0);
    chmodSync(nested, 0);
    try {
      const child = startLauncher();
      const stderr: Buffer[] = [];
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.stdin?.end(encodeFrame({ op: "open", directories: [dir] }));
      assert.equal(await stopped(child, 10_000), 0, textOf(stderr));
      assert.notEqual(readFileSync(file, "utf8"), "");
      assert.notEqual(statSync(nested).mode & 0o777, 0);
      assert.equal(statSync(odd).mode & 0o777, 0o660);
    } finally {
      chmodSync(nested, 0o700);
      chmodSync(file, 0o600);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function alive(pid: number | undefined): Promise<boolean> {
  if (pid === undefined) return Promise.resolve(false);
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    if (
      stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .startsWith("Z ")
    )
      return Promise.resolve(false);
    process.kill(pid, 0);
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}

async function waitFor(read: () => Promise<number | undefined>): Promise<number | undefined> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const found = await read();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
}

async function waitForGone(pid: number | undefined): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!(await alive(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !(await alive(pid));
}

describe("what the start check of the agent user refuses", () => {
  const report = (workRoot: "ready" | "closed" | "writable" | "wrong-group") => ({
    ...{ readable: [], db: "skipped" as const, workRoot, protectedHardlinks: true },
  });

  it("wants a work root the agent can use and cannot write", () => {
    assert.equal(runAsRefusal(report("ready")), null);
    assert.match(runAsRefusal(report("writable")) ?? "", /replace the folders.*2750/u);
    for (const state of ["closed", "wrong-group"] as const)
      assert.match(runAsRefusal(report(state)) ?? "", /group hailwork.*2750/u);
  });

  it("reads both switches for Windows programs", async () => {
    const said =
      (first: string | null | Error, late: string | null | Error) =>
      (file: string): Promise<string | null> => {
        if (file === "/etc/wsl.conf") return Promise.resolve("[interop]\nenabled=false\n");
        const answer = file.endsWith("-late") ? late : first;
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      };
    assert.equal(await windowsInterop(said("disabled\n", "enabled\n")), true);
    assert.equal(await windowsInterop(said(new Error("no"), "enabled\n")), true);
    assert.equal(await windowsInterop(said("disabled\n", new Error("no"))), null);
    assert.equal(await windowsInterop(said("disabled\n", null)), false);
    assert.equal(await windowsInterop(said(null, null)), false);
  });

  it("wants the channel to Windows off in wsl.conf too, because /init can be called directly", async () => {
    const off = (config: string | null) =>
      windowsInterop((file) => Promise.resolve(file === "/etc/wsl.conf" ? config : "disabled\n"));
    assert.equal(
      await off("[boot]\r\nsystemd=true\r\n[Interop]\r\nEnabled = FALSE\r\n# on\r\n"),
      false,
    );
    for (const on of [
      null,
      "",
      "[interop]\nappendWindowsPath=false\n",
      "[interop]\n# enabled=false\n",
      "[interop]\nenabled=true\n",
      "[interop]\nenabled=false\nenabled=true\n",
      "[automount]\nenabled=false\n",
      "[interop ]\nenabled=false\n",
      "[interop]\nenabled=false # off\n",
      '[interop]\nenabled="false"\n',
      "[interop]\nappendWindowsPath=x\\\nenabled=false\n",
    ])
      assert.equal(await off(on), true, String(on));
    const unread = (file: string): Promise<string | null> =>
      file === "/etc/wsl.conf" ? Promise.reject(new Error("no")) : Promise.resolve(null);
    assert.equal(await windowsInterop(unread), null);
  });
});
