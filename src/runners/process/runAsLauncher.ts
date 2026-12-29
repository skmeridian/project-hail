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
import { access, chmod, open, readdir, readFile, lstat, readlink, unlink } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";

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

function startTimeOf(stat: string): string | null {
  const fields = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/u);
  const value = fields[19];
  return value !== undefined && /^\d+$/u.test(value) ? value : null;
}

function hasMarker(environ: Buffer, marker: string): boolean {
  return environ.toString("utf8").split("\0").includes(`${RUN_MARKER_ENV}=${marker}`);
}

function insideFolders(file: string, folders: readonly string[]): boolean {
  const absolute = path.resolve(file);
  return folders.some((folder) => {
    const root = path.resolve(folder);
    const relative = path.relative(root, absolute);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  });
}

async function marked(
  marker: string,
  directories: readonly string[] = [],
): Promise<{ pid: number; pgrp: number; start: string }[]> {
  const found: { pid: number; pgrp: number; start: string }[] = [];
  const uid = process.getuid?.();
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1) continue;
    const environ = await readFile(`/proc/${name}/environ`).catch(() => null);
    const status = await readFile(`/proc/${name}/status`, "utf8").catch(() => "");
    if (uid === undefined || /^Uid:\s+(\d+)/mu.exec(status)?.[1] !== String(uid)) continue;
    const carriesMarker = environ !== null && hasMarker(environ, marker);
    if (!carriesMarker && directories.length > 0) {
      const cwd = await readlink(`/proc/${name}/cwd`).catch(() => null);
      if (cwd === null || !insideFolders(cwd, directories)) continue;
    } else if (!carriesMarker) continue;
    const stat = await readFile(`/proc/${name}/stat`, "utf8").catch(() => null);
    const pgrp = stat === null ? null : pgrpOf(stat);
    const start = stat === null ? null : startTimeOf(stat);
    if (pgrp !== null && start !== null) found.push({ pid, pgrp, start });
  }
  return found;
}

async function ancestors(pid: number): Promise<Set<number>> {
  const found = new Set<number>([pid]);
  let current = pid;
  while (current > 1) {
    const status = await readFile(`/proc/${String(current)}/status`, "utf8").catch(() => "");
    const parent = Number(/^PPid:\s+(\d+)/mu.exec(status)?.[1]);
    if (!Number.isInteger(parent) || parent < 1 || found.has(parent)) break;
    found.add(parent);
    current = parent;
  }
  return found;
}

/** Ends every process with this marker except this process and its own group. */
async function reap(marker: string, directories: readonly string[] = []): Promise<void> {
  const protectedPids = await ancestors(process.pid);
  let emptyScans = 0;
  for (let scan = 0; scan < 40 && emptyScans < 2; scan += 1) {
    const rows = (await marked(marker, directories)).filter((row) => !protectedPids.has(row.pid));
    if (rows.length === 0) {
      emptyScans += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }
    emptyScans = 0;
    for (const row of rows) {
      const currentEnv = await readFile(`/proc/${String(row.pid)}/environ`).catch(() => null);
      const currentStat = await readFile(`/proc/${String(row.pid)}/stat`, "utf8").catch(() => null);
      const currentStatus = await readFile(`/proc/${String(row.pid)}/status`, "utf8").catch(
        () => "",
      );
      const currentCwd = await readlink(`/proc/${String(row.pid)}/cwd`).catch(() => null);
      if (
        currentStat === null ||
        /^Uid:\s+(\d+)/mu.exec(currentStatus)?.[1] !== String(process.getuid?.()) ||
        startTimeOf(currentStat) !== row.start ||
        (!(currentEnv !== null && hasMarker(currentEnv, marker)) &&
          (currentCwd === null || !insideFolders(currentCwd, directories)))
      )
        continue;
      try {
        process.kill(row.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (emptyScans < 2) throw new Error("marked processes remained after repeated reap scans");
}

function fail(message: string): never {
  process.stderr.write(`hail launcher: ${message}\n`, () => process.exit(1));
  throw new Error(message);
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
  child.on("error", (error) => {
    const code = "code" in error && error.code === "ENOENT" ? 127 : 126;
    process.stderr.write(`hail launcher: could not start ${spec.command}: ${error.message}\n`);
    finish(code);
  });
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(spec.stdin ?? "");
  let ended = false;
  let controlEnded = false;
  const finish = (code: number): void => {
    if (ended) return;
    ended = true;
    void (async (): Promise<void> => {
      try {
        await reap(spec.marker, spec.directories);
      } catch (error) {
        const message = error instanceof Error ? error.message : "the reap failed";
        process.stderr.write(`hail launcher: ${message}\n`);
      }
      process.exit(code);
    })();
  };
  child.on("exit", (code, signal) => finish(signal === null ? (code ?? 1) : 128));
  const stopWhenControlCloses = (): void => {
    if (controlEnded) return;
    controlEnded = true;
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) finish(137);
    }, 100);
  };
  process.stdin.on("end", stopWhenControlCloses);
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
    cwd: "/",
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
    leader.send(spec, (error) => resolve(error === null || error === undefined));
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
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      ["ENOENT", "ENOTDIR", "EACCES"].includes(String(error.code))
    )
      return false;
    throw error;
  }
  await handle.close();
  return true;
}

async function canWrite(dir: string): Promise<boolean> {
  let info;
  try {
    info = await lstat(dir);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      ["ENOENT", "ENOTDIR", "EACCES"].includes(String(error.code))
    )
      return false;
    throw error;
  }
  if (info?.isDirectory() !== true) return false;
  const file = path.join(dir, `.hail-probe-${String(process.pid)}`);
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
  let handle;
  try {
    handle = await open(file, flags, 0o600);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      ["EACCES", "EPERM", "EROFS", "ENOENT"].includes(String(error.code))
    )
      return false;
    throw error;
  }
  await handle.close();
  await unlink(file);
  return true;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

async function openOwnedPath(target: string, directory: boolean, mode: number) {
  const flags =
    constants.O_RDONLY |
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK |
    (directory ? constants.O_DIRECTORY : 0);
  try {
    return await open(target, flags);
  } catch (error) {
    if (errorCode(error) === "EACCES") {
      const before = await lstat(target).catch(() => null);
      if (before === null || before.isSymbolicLink()) return null;
      await chmod(target, mode);
      try {
        return await open(target, flags);
      } catch (retryError) {
        if (["ENOENT", "ENOTDIR", "ELOOP"].includes(errorCode(retryError) ?? "")) return null;
        throw retryError;
      }
    }
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(errorCode(error) ?? "")) return null;
    throw error;
  }
}

function probeDb(db: {
  host: string;
  port: number;
  database: string;
  user: string;
}): Promise<"authenticated" | "challenged" | "unreachable"> {
  return new Promise((resolve) => {
    const socket = connect({ host: db.host, port: db.port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("unreachable");
    }, 2_000);
    const done = (answer: "unreachable" | "authenticated" | "challenged"): void => {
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
  let db: "authenticated" | "challenged" | "unreachable" | "skipped" = "skipped";
  if (frame.db !== undefined) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      db = await probeDb(frame.db);
      if (db !== "unreachable") break;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  const writable = frame.writeDir === undefined ? "skipped" : await canWrite(frame.writeDir);
  const protectedHardlinks =
    (await readFile("/proc/sys/fs/protected_hardlinks", "utf8").catch(() => "0")).trim() === "1";
  const release = await readFile("/proc/sys/kernel/osrelease", "utf8").catch(() => "");
  const wsl = release.toLowerCase().includes("microsoft");
  let windowsDriveReadable: boolean | null = false;
  let windowsInteropEnabled: boolean | null = false;
  if (wsl) {
    const mounts = await readFile("/proc/mounts", "utf8").catch(() => null);
    if (mounts === null) windowsDriveReadable = null;
    else {
      for (const line of mounts.split(/\r?\n/u)) {
        const fields = line.split(/\s+/u);
        const mountPoint = fields[1]?.replaceAll("\\040", " ").replaceAll("\\011", "\t");
        if ((fields[2] === "9p" || fields[2] === "drvfs") && mountPoint !== undefined) {
          if (await canRead(mountPoint)) windowsDriveReadable = true;
        }
      }
    }
    let interop: string | null = null;
    for (const file of [
      "/proc/sys/fs/binfmt_misc/WSLInterop",
      "/proc/sys/fs/binfmt_misc/WSLInterop-late",
    ]) {
      try {
        interop = await readFile(file, "utf8");
        break;
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code !== "ENOENT"
        ) {
          windowsInteropEnabled = null;
        }
      }
    }
    if (interop !== null) windowsInteropEnabled = /^enabled\s*$/mu.test(interop);
  }
  const groupsText = await readFile("/etc/group", "utf8").catch(() => null);
  const gidsText = await readFile("/proc/self/status", "utf8").catch(() => null);
  const groupsKnown = groupsText !== null && gidsText !== null;
  const gidLine = gidsText === null ? undefined : /^Gid:\s+(\d+)/mu.exec(gidsText)?.[1];
  const gids = new Set([
    ...(gidLine === undefined ? [] : [gidLine]),
    ...(gidsText === null ? [] : (/^Groups:\s*(.*)$/mu.exec(gidsText)?.[1] ?? "").split(/\s+/u)),
  ]);
  const privileged = new Set([
    "root",
    "shadow",
    "incus-admin",
    "podman",
    "docker",
    "lxd",
    "sudo",
    "wheel",
    "disk",
  ]);
  const dangerousGroups = (groupsText ?? "").split(/\r?\n/u).flatMap((line) => {
    const fields = line.split(":");
    const name = fields[0];
    const gid = fields[2];
    return name !== undefined && gid !== undefined && privileged.has(name) && gids.has(gid)
      ? [name]
      : [];
  });
  const socketPaths = ["/var/run/docker.sock", "/run/docker.sock", "/run/podman/podman.sock"];
  const writableSockets: string[] = [];
  for (const socket of socketPaths) {
    try {
      await access(socket, constants.W_OK);
      writableSockets.push(socket);
    } catch {
      // Missing and protected sockets are safe for this user.
    }
  }
  const writableInstallPaths: string[] = [];
  for (const target of frame.installPaths ?? []) {
    const parent = path.dirname(target);
    const parentInfo = await lstat(parent).catch(() => null);
    const stickyOwnedByOther =
      parentInfo !== null &&
      (parentInfo.mode & 0o1000) !== 0 &&
      parentInfo.uid !== process.getuid?.();
    if (!stickyOwnedByOther && (await canWrite(parent))) writableInstallPaths.push(parent);
    try {
      await access(target, constants.W_OK);
      writableInstallPaths.push(target);
    } catch {
      // Not writable.
    }
  }
  const sudoRule = await new Promise<"allowed" | "denied" | "unknown">((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn("sudo", ["-n", "-l"], {
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        stdio: "ignore",
      });
    } catch {
      resolve("unknown");
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve("unknown");
    }, 2_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve("code" in error && error.code === "ENOENT" ? "denied" : "unknown");
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? "allowed" : code === null ? "unknown" : "denied");
    });
  });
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
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(
      JSON.stringify({
        readable,
        db,
        writable,
        protectedHardlinks,
        unownedProcesses,
        dangerousGroups,
        groupsKnown,
        writableSockets,
        sudoRule,
        writableInstallPaths: [...new Set(writableInstallPaths)],
        wsl,
        ...(wsl ? { windowsDriveReadable, windowsInteropEnabled } : {}),
      }),
      (error) =>
        error === undefined || error === null
          ? resolve()
          : reject(error instanceof Error ? error : new Error(String(error))),
    );
  });
}

/** Opens this user's files below any supplied absolute roots, without following links. */
async function openOwned(directories: readonly string[]): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined) fail("open requires a Linux user id");
  const first = directories[0];
  let gid: number | undefined;
  if (first !== undefined) {
    try {
      gid = (await lstat(first)).gid;
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) return;
      throw error;
    }
  }
  if (gid === undefined) return;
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
        const handle = await openOwnedPath(target, true, 0o700);
        if (handle === null) return;
        try {
          const current = await handle.stat();
          if (current.dev !== info.dev || current.ino !== info.ino) return;
          if (current.gid !== gid) await handle.chown(uid, gid);
          if ((current.mode & 0o7777) !== 0o2770) await handle.chmod(0o2770);
        } finally {
          await handle.close();
        }
      }
      for (const entry of await readdir(target, { withFileTypes: true })) {
        if (!entry.isSymbolicLink()) await visit(path.join(target, entry.name));
      }
    } else if (info.uid === uid && info.isFile() && info.nlink === 1) {
      // The request may name any absolute directory; only this agent's own files are opened.
      const desired = 0o660 | ((info.mode & 0o0100) !== 0 ? 0o0100 | 0o0010 : 0);
      const handle = await openOwnedPath(target, false, desired);
      if (handle === null) return;
      try {
        const current = await handle.stat();
        if (current.dev !== info.dev || current.ino !== info.ino) return;
        if (current.gid !== gid) await handle.chown(uid, gid);
        if ((current.mode & 0o7777) !== desired) await handle.chmod(desired);
      } finally {
        await handle.close();
      }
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
    await reap(frame.marker, frame.directories);
    return;
  }
  if (frame.op === "find") {
    const rows = await marked(frame.marker, frame.directories);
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

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "the launcher failed";
  process.stderr.write(`hail launcher: ${message}\n`, () => process.exit(1));
});
