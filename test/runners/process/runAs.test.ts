import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { RUN_MARKER_ENV } from "../../../src/runners/process/marker.js";
import { callRunAs } from "../../../src/runners/process/runAsCall.js";
import {
  accountFromPasswd,
  databaseTarget,
  encodeFrame,
  homeFromPasswd,
  isRunUser,
  parseFrame,
  parseProbeReport,
  postgresStartup,
  runAsRefusal,
  sudoArgv,
  sudoersRule,
} from "../../../src/runners/process/runAs.js";
import type { RunAsFrame } from "../../../src/runners/process/runAs.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const launcher = path.join(root, "src/runners/process/runAsLauncher.ts");
const linux = process.platform === "linux";

describe("run_as rules", () => {
  it("resolves at the call timeout even when the child does not exit", async () => {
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
        frame: { op: "find", marker: "run-as-test" },
      });
      assert.equal(result.code, null);
      assert.equal(result.timedOut, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
      runAsRefusal({ readable: [], db: "unreachable", writable: true, protectedHardlinks: true }),
      null,
    );
    assert.match(
      runAsRefusal({
        readable: ["/etc/hail/app.pem"],
        db: "skipped",
        writable: "skipped",
        protectedHardlinks: true,
      }) ?? "",
      /0600/u,
    );
    assert.match(
      runAsRefusal({
        readable: [],
        db: "authenticated",
        writable: true,
        protectedHardlinks: true,
      }) ?? "",
      /pg_hba.conf/u,
    );
    assert.match(
      runAsRefusal({
        readable: [],
        db: "unreachable",
        writable: true,
        protectedHardlinks: false,
      }) ?? "",
      /protected_hardlinks/u,
    );
    assert.match(
      runAsRefusal({ readable: [], db: "skipped", writable: false, protectedHardlinks: true }) ??
        "",
      /hailwork/u,
    );
    assert.equal(
      parseProbeReport(
        '{"readable":[],"db":"challenged","writable":true,"protectedHardlinks":true}',
      )?.db,
      "challenged",
    );
  });
});

function textOf(chunks: readonly Buffer[]): string {
  return Buffer.concat(chunks).toString("utf8");
}

function startLauncher(): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", launcher], {
    cwd: root,
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
    stdio: ["pipe", "pipe", "pipe"],
  });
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
      }),
    );
    const code = await stopped(child, 30_000);
    if (code === null) child.kill("SIGKILL");
    assert.equal(code, 0, textOf(stderr));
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
      child.stdin?.end(encodeFrame({ op: "reap", marker: drop }));
      assert.equal(await stopped(child, 30_000), 0);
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

  it("probes files it can see and a directory it can write", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hail-probe-"));
    const present = path.join(dir, "seen");
    writeFileSync(present, "x");
    try {
      const child = startLauncher();
      const stdout: Buffer[] = [];
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stdin?.end(
        encodeFrame({
          op: "probe",
          paths: [present, path.join(dir, "missing")],
          writeDir: dir,
        }),
      );
      assert.equal(await stopped(child, 30_000), 0);
      const report = parseProbeReport(textOf(stdout));
      assert.deepEqual(report?.readable, [present], textOf(stdout));
      assert.equal(report?.db, "skipped");
      assert.equal(report?.writable, true);
      assert.equal(typeof report?.protectedHardlinks, "boolean");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function alive(pid: number | undefined): Promise<boolean> {
  if (pid === undefined) return Promise.resolve(false);
  try {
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
