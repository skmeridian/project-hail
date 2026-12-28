#!/usr/bin/env node
/**
 * The one program sudoers allows the worker to run as the agent user.
 *
 * Node cannot put the current process into a new session, and an extra pipe
 * (fd 3 and above) is readable by the parent only, so it cannot carry the
 * command to a child. The closest thing that works: this process reads one
 * length-prefixed frame from stdin (sudo keeps fd 0 and closes every fd above
 * it), then re-execs itself with `detached` so the new process is the session
 * leader. The same frame is sent to that leader on the IPC channel Node
 * opens for the re-exec, which sudo never sees. The leader's environment
 * carries the run marker at exec. The command runs in that process group.
 * When the control pipe closes, including because Hail was killed, the leader
 * ends the group. A reap frame ends only processes whose environment carries
 * that marker.
 *
 * Nothing after the launcher path is an argument, so the sudoers rule can
 * name the two paths and no wildcard.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, constants, read } from "node:fs";
import { open, readdir, readFile, lstat, unlink, chmod } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { RUN_AS_LEADER_ENV, RUN_MARKER_ENV, parseFrame, postgresStartup } from "./runAs.js";
import type { RunAsCommand, RunAsFrame } from "./runAs.js";

function readExact(fd: number, n: number): Promise<Buffer> {
  const buf = Buffer.alloc(n);
  let off = 0;
  return new Promise((resolve, reject) => {
    const step = (): void => {
      read(fd, buf, off, n - off, null, (error, bytes) => {
        if (error !== null) {
          reject(error);
          return;
        }
        if (bytes === 0) {
          reject(new Error("the control pipe closed"));
          return;
        }
        off += bytes;
        if (off < n) step();
        else resolve(buf);
      });
    };
    step();
  });
}

async function readFrame(fd: number): Promise<RunAsFrame> {
  const head = await readExact(fd, 4);
  const length = head.readUInt32BE(0);
  if (length < 2 || length > 4_000_000) throw new Error("the run frame is not valid");
  const frame = parseFrame((await readExact(fd, length)).toString("utf8"));
  if (frame === null) throw new Error("the run frame is not valid");
  return frame;
}

function pgrpOf(stat: string): number | null {
  const fields = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/u);
  const pgrp = Number(fields[2]);
  return Number.isInteger(pgrp) && pgrp > 1 ? pgrp : null;
}

function hasMarker(environ: Buffer, marker: string): boolean {
  return environ.toString("utf8").split("\0").includes(`${RUN_MARKER_ENV}=${marker}`);
}

async function marked(marker: string): Promise<{ pid: number; pgrp: number }[]> {
  const found: { pid: number; pgrp: number }[] = [];
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1) continue;
    const environ = await readFile(`/proc/${name}/environ`).catch(() => null);
    if (environ === null || !hasMarker(environ, marker)) continue;
    const stat = await readFile(`/proc/${name}/stat`, "utf8").catch(() => null);
    const pgrp = stat === null ? null : pgrpOf(stat);
    if (pgrp !== null) found.push({ pid, pgrp });
  }
  return found;
}

/** Ends every process with this marker except this process and its own group. */
async function reap(marker: string): Promise<void> {
  const self = pgrpOf(await readFile("/proc/self/stat", "utf8").catch(() => "")) ?? process.pid;
  const groups = new Set<number>();
  for (const row of await marked(marker)) {
    if (row.pid === process.pid || row.pgrp === self) continue;
    groups.add(row.pgrp);
    if (row.pgrp !== row.pid) {
      try {
        process.kill(row.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const pgrp of groups) {
    try {
      process.kill(-pgrp, "SIGKILL");
    } catch {
      // Already gone, or not ours.
    }
  }
}

function fail(message: string): never {
  process.stderr.write(`hail launcher: ${message}\n`);
  process.exit(1);
}

function lead(spec: RunAsCommand): void {
  const env: Record<string, string> = {};
  for (const [name, value] of spec.env) env[name] = value;
  process.umask(0o002);
  const child: ChildProcess = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env,
    stdio: ["pipe", "inherit", "inherit"],
  });
  child.on("error", () => undefined);
  child.stdin?.on("error", () => undefined);
  if (spec.stdin !== undefined) child.stdin?.write(spec.stdin);
  child.stdin?.end();
  let ended = false;
  const finish = (code: number): void => {
    if (ended) return;
    ended = true;
    void (async (): Promise<void> => {
      // Same group: signal each other member. Another group only when it carries this marker,
      // so a second worker's job, which has a different marker, is left alone.
      for (const name of await readdir("/proc")) {
        if (!/^\d+$/u.test(name)) continue;
        const pid = Number(name);
        if (pid <= 1 || pid === process.pid) continue;
        const stat = await readFile(`/proc/${name}/stat`, "utf8").catch(() => null);
        if (stat !== null && pgrpOf(stat) === process.pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      await reap(spec.marker);
      if (child.pid !== undefined) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      process.exit(code);
    })();
  };
  child.on("exit", (code, signal) => finish(signal === null ? (code ?? 1) : 128));
  process.stdin.on("end", () => finish(137));
  process.stdin.on("data", () => finish(137));
  process.stdin.resume();
}

function commandFromMessage(message: unknown): RunAsCommand | null {
  if (typeof message !== "object" || message === null) return null;
  const frame = parseFrame(JSON.stringify(message));
  return frame?.op === "run" ? frame : null;
}

/** Registered before the event loop, so the frame cannot arrive first. */
const leaderCommand: Promise<RunAsCommand> | undefined =
  process.env[RUN_AS_LEADER_ENV] === "1"
    ? new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the leader got no command")), 10_000);
        process.on("message", (message: unknown) => {
          clearTimeout(timer);
          const command = commandFromMessage(message);
          if (command === null) reject(new Error("the leader was not given a command"));
          else resolve(command);
        });
      })
    : undefined;

function leaderExit(leader: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    leader.on("error", () => resolve(127));
    leader.on("exit", (exit, signal) => resolve(exit ?? (signal === null ? 1 : 128)));
  });
}

async function becomeLeader(spec: RunAsCommand): Promise<void> {
  const script = process.argv[1];
  if (script === undefined) fail("the launcher has no path");
  const leader = spawn(process.execPath, [...process.execArgv, script], {
    detached: true,
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    env: {
      PATH: "/usr/bin:/bin",
      LANG: "C",
      [RUN_MARKER_ENV]: spec.marker,
      [RUN_AS_LEADER_ENV]: "1",
    },
  });
  const code = leaderExit(leader);
  const started = await new Promise<boolean>((resolve) => {
    leader.once("spawn", () => resolve(true));
    leader.once("error", () => resolve(false));
  });
  if (!started) process.exit(await code);
  // The leader holds its own copy of the control pipe. This process must not keep one.
  try {
    closeSync(0);
  } catch {
    // Already closed.
  }
  const sent = await new Promise<boolean>((resolve) => {
    const queued = leader.send(spec, (error) => resolve(error === null || error === undefined));
    if (!queued) resolve(false);
  });
  if (!sent) {
    if (leader.pid !== undefined) {
      try {
        process.kill(-leader.pid, "SIGKILL");
      } catch {
        // The leader may already be gone.
      }
    }
    fail("the leader did not take the command");
  }
  process.exit(await code);
}

async function canRead(file: string): Promise<boolean> {
  const handle = await open(file, constants.O_RDONLY).catch(() => null);
  if (handle === null) return false;
  await handle.close();
  return true;
}

async function canWrite(dir: string): Promise<boolean> {
  const info = await lstat(dir).catch(() => null);
  if (info?.isDirectory() !== true) return false;
  const file = path.join(dir, `.hail-probe-${String(process.pid)}`);
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
  const handle = await open(file, flags, 0o600).catch(() => null);
  if (handle === null) return false;
  await handle.close();
  await unlink(file).catch(() => undefined);
  return true;
}

function probeDb(db: {
  host: string;
  port: number;
  database: string;
  user: string;
}): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host: db.host, port: db.port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("unreachable");
    }, 2_000);
    const done = (answer: string): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    socket.on("error", () => done("unreachable"));
    socket.on("connect", () => socket.write(postgresStartup(db)));
    socket.on("data", (buf: Buffer) => {
      const authenticated = buf.length >= 9 && buf[0] === 0x52 && buf.readInt32BE(5) === 0;
      done(authenticated ? "authenticated" : "challenged");
    });
  });
}

async function runProbe(frame: Extract<RunAsFrame, { op: "probe" }>): Promise<void> {
  const readable: string[] = [];
  for (const file of frame.paths) if (await canRead(file)) readable.push(file);
  const db = frame.db === undefined ? "skipped" : await probeDb(frame.db);
  const writable = frame.writeDir === undefined ? "skipped" : await canWrite(frame.writeDir);
  const protectedHardlinks =
    (await readFile("/proc/sys/fs/protected_hardlinks", "utf8").catch(() => "0")).trim() === "1";
  const uid = process.getuid?.();
  let unownedProcesses = 0;
  if (uid !== undefined) {
    for (const name of await readdir("/proc")) {
      if (!/^\d+$/u.test(name) || Number(name) === process.pid) continue;
      const status = await readFile(`/proc/${name}/status`, "utf8").catch(() => "");
      const realUid = /^Uid:\s+(\d+)/mu.exec(status)?.[1];
      if (realUid !== String(uid)) continue;
      const environ = await readFile(`/proc/${name}/environ`).catch(() => null);
      if (environ === null || !environ.toString("utf8").includes(`${RUN_MARKER_ENV}=`)) {
        unownedProcesses += 1;
      }
    }
  }
  process.stdout.write(
    JSON.stringify({ readable, db, writable, protectedHardlinks, unownedProcesses }),
  );
}

/** Opens this user's files below any supplied absolute roots, without following links. */
async function openOwned(directories: readonly string[]): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined) fail("open requires a Linux user id");
  const visit = async (target: string): Promise<void> => {
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return;
      }
      throw error;
    }
    if (info.isDirectory()) {
      if (info.uid === uid) {
        const desired = (info.mode & 0o7000) | (info.mode & 0o700) | 0o2770;
        if ((info.mode & 0o7777) !== desired) await chmod(target, desired);
      }
      for (const entry of await readdir(target, { withFileTypes: true })) {
        if (!entry.isSymbolicLink()) await visit(path.join(target, entry.name));
      }
    } else if (info.uid === uid && info.isFile() && info.nlink === 1) {
      // The request may name any absolute directory; only this agent's own files are opened.
      const desired = (info.mode & 0o7700) | 0o660 | ((info.mode & 0o0100) !== 0 ? 0o0010 : 0);
      if ((info.mode & 0o7777) !== desired) await chmod(target, desired);
    }
  };
  for (const directory of directories) await visit(directory);
}

async function main(): Promise<void> {
  if (leaderCommand !== undefined) {
    lead(await leaderCommand);
    return;
  }
  const frame = await readFrame(0);
  if (frame.op === "run") {
    await becomeLeader(frame);
    return;
  }
  if (frame.op === "reap") {
    await reap(frame.marker);
    return;
  }
  if (frame.op === "find") {
    const rows = await marked(frame.marker);
    process.stdout.write(rows.map((row) => String(row.pid)).join("\n"));
    return;
  }
  if (frame.op === "open") {
    await openOwned(frame.directories);
    return;
  }
  if (frame.op !== "probe") fail("the run frame is not valid");
  await runProbe(frame);
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "the launcher failed";
    process.stderr.write(`hail launcher: ${message}\n`);
    process.exit(1);
  });
}
