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
import { closeSync, constants, read, writeSync } from "node:fs";
import { access, chmod, open, readdir, readFile, lstat, readlink, unlink } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";

import {
  RUN_AS_LEADER_ENV,
  RUN_MARKER_ENV,
  controlGroupOf,
  formatRunAsProcess,
  groupWithin,
  mayBeOfRun,
  parseFrame,
  postgresStartup,
  zombieHasLiveThreads,
  windowsInterop,
  windowsMountPoints,
} from "./runAs.js";
import type { RunAsCommand, RunAsFrame, WorkRootProbe } from "./runAs.js";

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

interface ProcessRow {
  pid: number;
  pgrp: number;
  ppid: number;
  start: string;
  marker: string | null;
  inScope: boolean;
}

/** The control group systemd keeps the process in, or null when it cannot be read. */
async function controlGroup(pid: string): Promise<string | null> {
  const text = await readFile(`/proc/${pid}/cgroup`, "utf8").catch(() => "");
  return controlGroupOf(text);
}

/**
 * Whether the agents may start programs outside the control group of the
 * worker: sudo opened a session of its own, or their user manager can be
 * reached. The run_as drop-in hides `/run/user` for that reason.
 */
async function isOpenScope(own: string | null, worker: string | null): Promise<boolean> {
  if (own === null || worker === null || !groupWithin(own, worker)) return true;
  return access(`/run/user/${String(process.getuid?.())}`).then(
    () => true,
    () => false,
  );
}

async function scan(
  marker: string,
  directories: readonly string[] = [],
  workerCgroup: string | null = null,
  since: string | null = null,
): Promise<{ rows: ProcessRow[]; unreadable: string[] }> {
  const found: ProcessRow[] = [];
  const unreadable: string[] = [];
  const ownGroup = await controlGroup("self");
  const uid = process.getuid?.();
  const openScope = await isOpenScope(ownGroup, workerCgroup);
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1) continue;
    const environ = await readFile(`/proc/${name}/environ`).catch(() => null);
    const status = await readFile(`/proc/${name}/status`, "utf8").catch(() => "");
    if (uid === undefined || /^Uid:\s+(\d+)/mu.exec(status)?.[1] !== String(uid)) continue;
    const stat = await readFile(`/proc/${name}/stat`, "utf8").catch(() => null);
    if (stat === null) continue;
    const statFields = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/u);
    const state = statFields[0] ?? "";
    const threads = Number(/^Threads:\s+(\d+)/mu.exec(status)?.[1]);
    if (
      (state === "Z" && !zombieHasLiveThreads(state, Number.isInteger(threads) ? threads : null)) ||
      state === "X"
    )
      continue;
    const foundMarker =
      environ === null
        ? undefined
        : environ
            .toString("utf8")
            .split("\0")
            .find((item) => item.startsWith(`${RUN_MARKER_ENV}=`))
            ?.slice(RUN_MARKER_ENV.length + 1);
    const carriesMarker = foundMarker === marker;
    const cwd = await readlink(`/proc/${name}/cwd`).catch(() => null);
    const inFolder = cwd !== null && insideFolders(cwd, directories);
    const start = startTimeOf(stat);
    if (environ === null && cwd === null) {
      const group = await controlGroup(name);
      if (mayBeOfRun({ group, start, ownGroup, uid, openScope, since }))
        unreadable.push(`${name} ${state}`);
    }
    const otherRun = foundMarker !== undefined && foundMarker !== "" && !carriesMarker;
    const pgrp = pgrpOf(stat);
    // From the same reading as the group and the start time.
    const ppid = Number(statFields[1]);
    if (pgrp !== null && start !== null && Number.isInteger(ppid))
      found.push({
        pid,
        pgrp,
        ppid,
        start,
        marker: foundMarker === undefined || foundMarker === "" ? null : foundMarker,
        // Another run's marker keeps its processes out, also inside this run's folders.
        inScope: carriesMarker || (inFolder && !otherRun),
      });
  }
  return { rows: found, unreadable };
}

/** Looks in a row that meet a process nobody can inspect, before that is the answer. */
const BLOCKED_SCANS = 5;

const notProven = (unreadable: readonly string[]): Error =>
  new Error(
    `cleanup not proven: agent processes could not be inspected (pid and state: ${unreadable.slice(0, 5).join(", ")})`,
  );

async function marked(
  marker: string,
  directories: readonly string[] = [],
  workerCgroup: string | null = null,
): Promise<ProcessRow[]> {
  let result = await scan(marker, directories, workerCgroup);
  for (let again = 0; again < BLOCKED_SCANS && result.unreadable.length > 0; again += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    result = await scan(marker, directories, workerCgroup);
  }
  if (result.unreadable.length > 0) throw notProven(result.unreadable);
  return result.rows.filter((row) => row.inScope);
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

/** Ends this run's group, marked processes, descendants and folder strays. */
async function reap(
  marker: string,
  directories: readonly string[] = [],
  workerCgroup: string | null = null,
  includeLeaderTree = false,
): Promise<void> {
  const protectedPids = await ancestors(process.pid);
  const ownStat = includeLeaderTree
    ? await readFile(`/proc/${String(process.pid)}/stat`, "utf8")
    : "";
  const group = includeLeaderTree ? pgrpOf(ownStat) : null;
  // What ran before the leader is not of this run.
  const since = includeLeaderTree ? startTimeOf(ownStat) : null;
  // Only the group this launcher leads itself: any other holds programs of someone else.
  const ownGroup = group === process.pid ? group : null;
  // By process id and start time, so that a reused id is not taken for a descendant.
  const descendants = new Map<number, string>();
  const isDescendant = (row: ProcessRow): boolean => descendants.get(row.pid) === row.start;
  let emptyScans = 0;
  let blockedScans = 0;
  let unreadable: readonly string[] = [];
  for (let scanNumber = 0; scanNumber < 40 && emptyScans < 2; scanNumber += 1) {
    const result = await scan(marker, directories, workerCgroup, since);
    const all = result.rows;
    if (includeLeaderTree) {
      const byPid = new Map(all.map((row) => [row.pid, row]));
      for (let grew = true; grew;) {
        grew = false;
        for (const row of all) {
          if (isDescendant(row) || protectedPids.has(row.pid)) continue;
          const parent = byPid.get(row.ppid);
          if (row.ppid !== process.pid && (parent === undefined || !isDescendant(parent))) continue;
          descendants.set(row.pid, row.start);
          grew = true;
        }
      }
    }
    unreadable = result.unreadable;
    const rows = all.filter(
      (row) =>
        !protectedPids.has(row.pid) &&
        (row.marker === marker ||
          row.inScope ||
          (includeLeaderTree && (row.pgrp === ownGroup || isDescendant(row)))),
    );
    if (rows.length === 0) {
      // A process that is ending cannot be inspected for a moment: that look proves nothing yet.
      emptyScans = unreadable.length === 0 ? emptyScans + 1 : 0;
      blockedScans = unreadable.length === 0 ? 0 : blockedScans + 1;
      if (blockedScans >= BLOCKED_SCANS) break;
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
      const belongsToLeaderTree = isDescendant(row) || row.pgrp === ownGroup;
      if (
        currentStat === null ||
        /^Uid:\s+(\d+)/mu.exec(currentStatus)?.[1] !== String(process.getuid?.()) ||
        startTimeOf(currentStat) !== row.start ||
        (currentEnv !== null && hasOtherMarker(currentEnv, marker) && !belongsToLeaderTree) ||
        (!(currentEnv !== null && hasMarker(currentEnv, marker)) &&
          !belongsToLeaderTree &&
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
  // Said only after everything that could be found is ended.
  if (unreadable.length > 0) throw notProven(unreadable);
  if (emptyScans < 2) throw new Error("marked processes remained after repeated reap scans");
}

function hasOtherMarker(environ: Buffer, marker: string): boolean {
  const value = environ
    .toString("utf8")
    .split("\0")
    .find((item) => item.startsWith(`${RUN_MARKER_ENV}=`));
  return value !== undefined && value !== `${RUN_MARKER_ENV}=${marker}`;
}

function fail(message: string): never {
  process.stderr.write(`hail launcher: ${message}\n`, () => process.exit(1));
  throw new Error(message);
}

function lead(spec: RunAsCommand): void {
  const env: Record<string, string> = {};
  for (const [name, value] of spec.env) env[name] = value;
  env[RUN_MARKER_ENV] = spec.marker;
  process.umask(0o002);
  // Before the program: its own first output may be half a line. It says that sudo let us in.
  writeSync(2, `hail launcher:${spec.nonce}: started\n`);
  const child: ChildProcess = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env,
    stdio: ["pipe", "inherit", "inherit"],
  });
  child.on("error", (error) => {
    const code = "code" in error && error.code === "ENOENT" ? 127 : 126;
    process.stderr.write(
      `hail launcher:${spec.nonce}: could not start ${spec.command}: ${error.message}\n`,
    );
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
        await reap(spec.marker, spec.directories, await controlGroup("self"), true);
      } catch (error) {
        const message = error instanceof Error ? error.message : "the reap failed";
        process.stderr.write(`hail launcher:${spec.nonce}: ${message}\n`);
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
  // sudo passes these on. This process stays to report how the run ended; what
  // ends the run is the control pipe, and the leader closes everything then.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.on(signal, () => undefined);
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

/** Looks at the work root as the agent user. */
async function probeWorkRoot(dir: string): Promise<WorkRootProbe> {
  // A link is refused: what it leads to is not what was looked at.
  const info = await lstat(dir).catch(() => null);
  if (info?.isDirectory() !== true) return "closed";
  // An owner can give itself the right to write at any time.
  if (info.uid === process.getuid?.() || (await canWrite(dir))) return "writable";
  try {
    await access(dir, constants.X_OK);
  } catch {
    return "closed";
  }
  const groups = [process.getegid?.(), ...(process.getgroups?.() ?? [])];
  return (info.mode & 0o2000) !== 0 && groups.includes(info.gid) ? "ready" : "wrong-group";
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

/** An entry of a held directory. A name is bytes, and need not be valid UTF-8. */
const entryPath = (fd: number, name: string | Buffer): Buffer =>
  Buffer.concat([Buffer.from(`/proc/self/fd/${String(fd)}/`), Buffer.from(name)]);

async function openOwnedPath(
  parentFd: number,
  name: string | Buffer,
  directory: boolean,
  mode: number,
) {
  const target = entryPath(parentFd, name);
  const flags =
    constants.O_RDONLY |
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK |
    (directory ? constants.O_DIRECTORY : 0);
  try {
    return await open(target, flags);
  } catch (error) {
    if (errorCode(error) === "EACCES") {
      const parent = await open(
        `/proc/self/fd/${String(parentFd)}`,
        constants.O_RDONLY | constants.O_DIRECTORY,
      ).catch(() => null);
      if (parent === null) return null;
      try {
        const before = await lstat(target).catch(() => null);
        if (before === null || before.isSymbolicLink()) return null;
        const anchored = entryPath(parent.fd, name);
        const handle = await open(anchored, flags).catch(() => null);
        if (handle !== null) {
          await handle.close();
          return open(anchored, flags);
        }
        const pinned = await open(
          anchored,
          0x200000 | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0),
        ).catch(() => null);
        if (pinned === null) return null;
        try {
          const pinnedInfo = await pinned.stat();
          if (pinnedInfo.isSymbolicLink()) return null;
          await chmod(`/proc/self/fd/${String(pinned.fd)}`, mode);
        } finally {
          await pinned.close();
        }
        const after = await lstat(anchored).catch(() => null);
        if (
          after === null ||
          after.isSymbolicLink() ||
          after.dev !== before.dev ||
          after.ino !== before.ino
        )
          return null;
      } finally {
        await parent.close();
      }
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
    let first = Buffer.alloc(0);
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
      first = Buffer.concat([first, buf]);
      if (first.length < 9) return;
      const authenticated = first[0] === 0x52 && first.readInt32BE(5) === 0;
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
  const workRoot = frame.writeDir === undefined ? "skipped" : await probeWorkRoot(frame.writeDir);
  const protectedHardlinks =
    (await readFile("/proc/sys/fs/protected_hardlinks", "utf8").catch(() => "0")).trim() === "1";
  const launcherGroup = await controlGroup("self");
  const unsafeProcessScope = await isOpenScope(launcherGroup, frame.workerCgroup ?? null);
  let release: string;
  try {
    release = await readFile("/proc/sys/kernel/osrelease", "utf8");
  } catch {
    throw new Error("could not determine the kernel release; refusing to assume this is not WSL");
  }
  const wsl = release.toLowerCase().includes("microsoft");
  let windowsDriveReadable: boolean | null = false;
  let windowsInteropEnabled: boolean | null = false;
  if (wsl) {
    const mounts = await readFile("/proc/mounts", "utf8").catch(() => null);
    if (mounts === null) windowsDriveReadable = null;
    else {
      for (const mountPoint of windowsMountPoints(mounts)) {
        if (await canRead(mountPoint)) windowsDriveReadable = true;
      }
    }
    windowsInteropEnabled = await windowsInterop(async (file) => {
      try {
        return await readFile(file, "utf8");
      } catch (error) {
        if (errorCode(error) === "ENOENT") return null;
        throw error;
      }
    });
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
    } catch (error) {
      if (!["ENOENT", "EACCES"].includes(errorCode(error) ?? "")) throw error;
      // A missing or access-protected socket is not writable by this account.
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
    const info = await lstat(target).catch(() => null);
    // In a folder like /tmp only the owner of an entry can replace it. On a file the bit means nothing.
    const sticky = info?.isDirectory() === true && (info.mode & 0o1000) !== 0;
    if (sticky && info.uid !== process.getuid?.()) continue;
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
        workRoot,
        protectedHardlinks,
        unownedProcesses,
        unsafeProcessScope,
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
  const visit = async (parentFd: number, name: string | Buffer): Promise<void> => {
    const target = entryPath(parentFd, name);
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
        const handle = await openOwnedPath(parentFd, name, true, 0o700);
        if (handle === null) return;
        try {
          const current = await handle.stat();
          if (
            current.uid !== uid ||
            current.nlink !== info.nlink ||
            current.dev !== info.dev ||
            current.ino !== info.ino
          )
            return;
          if (current.gid !== gid) await handle.chown(uid, gid);
          if ((current.mode & 0o7777) !== 0o2770) await handle.chmod(0o2770);
        } finally {
          await handle.close();
        }
      }
      const directory = await open(
        target,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      ).catch(() => null);
      if (directory === null) return;
      try {
        const listed = `/proc/self/fd/${String(directory.fd)}`;
        for (const entry of await readdir(listed, { encoding: "buffer" })) {
          await visit(directory.fd, entry);
        }
      } finally {
        await directory.close();
      }
    } else if (info.uid === uid && info.isFile() && info.nlink === 1) {
      // The request may name any absolute directory; only this agent's own files are opened.
      const desired = 0o660 | ((info.mode & 0o0100) !== 0 ? 0o0100 | 0o0010 : 0);
      const handle = await openOwnedPath(parentFd, name, false, desired);
      if (handle === null) return;
      try {
        const current = await handle.stat();
        if (
          current.uid !== uid ||
          current.nlink !== info.nlink ||
          current.dev !== info.dev ||
          current.ino !== info.ino
        )
          return;
        if (current.gid !== gid) await handle.chown(uid, gid);
        if ((current.mode & 0o7777) !== desired) await handle.chmod(desired);
      } finally {
        await handle.close();
      }
    }
  };
  for (const directory of directories) {
    const parent = await open(
      path.dirname(directory),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    ).catch(() => null);
    if (parent === null) continue;
    try {
      await visit(parent.fd, path.basename(directory));
    } finally {
      await parent.close();
    }
  }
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
    await reap(frame.marker, frame.directories, frame.workerCgroup);
    return;
  }
  if (frame.op === "find") {
    const rows = await marked(frame.marker, frame.directories, frame.workerCgroup);
    process.stdout.write(rows.map((row) => formatRunAsProcess(row.pid, row.start)).join("\n"));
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
