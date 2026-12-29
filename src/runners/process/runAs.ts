/**
 * Running an agent as another Linux user: the sudo argument array, the frame
 * on the control pipe, and the decisions the start check makes. Nothing here
 * starts a process. The launcher and the worker both use these rules, so the
 * sudoers line in the docs and the line a worker prints are the same string.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RUN_MARKER_ENV, isRunMarker } from "./marker.js";

/** A Linux account name that cannot be read as a flag or a sudoers metacharacter. */
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/u;
/** An absolute path sudoers can quote by appearing bare: no spaces, no separators it treats specially. */
const SUDOERS_PATH = /^\/[A-Za-z0-9._+@/-]+$/u;

export const RUN_AS_LEADER_ENV = "HAIL_RUN_AS_LEADER";

/** The most bytes one frame may carry. A larger one is refused, not truncated. */
export const MAX_FRAME_BYTES = 4_000_000;

export function isRunUser(user: string): boolean {
  return USER_NAME.test(user);
}

export function isSudoersPath(file: string): boolean {
  return SUDOERS_PATH.test(file);
}

/**
 * The exact sudoers rule. Null when a name or a path could not be written
 * without a wildcard or a shell character. There is no wildcard: sudoers
 * allows this command and nothing else.
 */
export function sudoersRule(
  hailUser: string,
  runUser: string,
  nodePath: string,
  launcherPath: string,
): string | null {
  if (!isRunUser(hailUser) || !isRunUser(runUser)) return null;
  if (!isSudoersPath(nodePath) || !isSudoersPath(launcherPath)) return null;
  return `${hailUser} ALL=(${runUser}) NOPASSWD: ${nodePath} ${launcherPath}`;
}

/** `sudo -n -u <user> -- <node> <launcher>`, and nothing after the launcher. */
export function sudoArgv(
  user: string,
  nodePath: string,
  launcherPath: string,
  sudo = "sudo",
): readonly string[] {
  return [sudo, "-n", "-u", user, "--", nodePath, launcherPath];
}

/** The launcher tsc emits beside this module. Under tsx that file is not there until a build. */
/** The node program that runs Hail, which is also the one the sudoers rule names. */
export function ownNodePath(): string {
  return process.execPath;
}

export function shippedLauncherPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "runAsLauncher.js");
}

export interface RunAsCommand {
  readonly op: "run";
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: readonly (readonly [string, string])[];
  readonly stdin?: string;
  readonly marker: string;
}

export interface RunAsMarker {
  readonly op: "reap" | "find";
  readonly marker: string;
}

export interface RunAsProbe {
  readonly op: "probe";
  readonly paths: readonly string[];
  readonly writeDir?: string;
  readonly db?: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly user: string;
  };
}

export interface RunAsOpen {
  readonly op: "open";
  readonly directories: readonly string[];
}

export type RunAsFrame = RunAsCommand | RunAsMarker | RunAsProbe | RunAsOpen;

export type ProbeDb = "authenticated" | "challenged" | "unreachable" | "skipped";

export interface ProbeReport {
  readonly readable: readonly string[];
  readonly db: ProbeDb;
  readonly writable: boolean | "skipped";
  readonly protectedHardlinks: boolean;
  readonly unownedProcesses?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlain(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0");
}

function parseRun(value: Record<string, unknown>): RunAsCommand | null {
  const { command, args, cwd, env, stdin, marker } = value;
  if (!isPlain(command) || command.length === 0) return null;
  if (!isPlain(cwd) || !path.isAbsolute(cwd)) return null;
  if (!isPlain(marker) || !isRunMarker(marker)) return null;
  if (!Array.isArray(args) || !args.every(isPlain)) return null;
  if (!Array.isArray(env)) return null;
  const pairs: [string, string][] = [];
  for (const pair of env) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isPlain(pair[0]) || !isPlain(pair[1])) {
      return null;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(pair[0])) return null;
    pairs.push([pair[0], pair[1]]);
  }
  if (stdin !== undefined && !isPlain(stdin)) return null;
  return {
    op: "run",
    command,
    args,
    cwd,
    env: pairs,
    ...(stdin === undefined ? {} : { stdin }),
    marker,
  };
}

function parseProbe(value: Record<string, unknown>): RunAsProbe | null {
  const { paths, writeDir, db } = value;
  if (!Array.isArray(paths) || !paths.every((one) => isPlain(one) && path.isAbsolute(one))) {
    return null;
  }
  if (writeDir !== undefined && !(isPlain(writeDir) && path.isAbsolute(writeDir))) return null;
  let target: RunAsProbe["db"];
  if (db !== undefined) {
    if (!isRecord(db) || !isPlain(db["host"]) || !isPlain(db["database"])) return null;
    if (!/^[\w.-]+$/u.test(db["host"]) || !/^[A-Za-z0-9_-]+$/u.test(db["database"])) return null;
    if (typeof db["port"] !== "number" || !Number.isInteger(db["port"])) return null;
    if (db["port"] < 1 || db["port"] > 65_535) return null;
    if (!isPlain(db["user"]) || !/^[A-Za-z0-9_-]+$/u.test(db["user"])) return null;
    target = { host: db["host"], port: db["port"], database: db["database"], user: db["user"] };
  }
  return {
    op: "probe",
    paths,
    ...(writeDir === undefined ? {} : { writeDir }),
    ...(target === undefined ? {} : { db: target }),
  };
}

/** The frame a launcher may act on, or null. Unknown operations are refused. */
export function parseFrame(text: string): RunAsFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (value["op"] === "reap" || value["op"] === "find") {
    const marker = value["marker"];
    return isPlain(marker) && isRunMarker(marker) ? { op: value["op"], marker } : null;
  }
  if (value["op"] === "probe") return parseProbe(value);
  if (value["op"] === "open") {
    const directories = value["directories"];
    return Array.isArray(directories) &&
      directories.every((one) => isPlain(one) && path.isAbsolute(one))
      ? { op: "open", directories }
      : null;
  }
  if (value["op"] === "run") return parseRun(value);
  return null;
}

export function encodeFrame(frame: RunAsFrame): Buffer {
  const json = Buffer.from(JSON.stringify(frame), "utf8");
  if (json.length > MAX_FRAME_BYTES) throw new Error("the run frame is too large");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(json.length);
  return Buffer.concat([head, json]);
}

/** Postgres startup as the configured URL user, with no password field. */
export function postgresStartup(database: {
  readonly user: string;
  readonly database: string;
}): Buffer {
  const proto = Buffer.alloc(4);
  proto.writeInt32BE(196608);
  const params = Buffer.from(`user\0${database.user}\0database\0${database.database}\0\0`, "utf8");
  const body = Buffer.concat([proto, params]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(4 + body.length);
  return Buffer.concat([head, body]);
}

/** Connection target of a postgres URL. The password is dropped; the user name is retained. */
export function databaseTarget(url: string): {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") return null;
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ""));
  const host = parsed.hostname;
  const user = decodeURIComponent(parsed.username);
  if (!/^[\w.-]+$/u.test(host) || !/^[A-Za-z0-9_-]+$/u.test(database)) return null;
  if (!/^[A-Za-z0-9_-]+$/u.test(user)) return null;
  const port = parsed.port === "" ? 5432 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { host, port, database, user };
}

export function parseProbeReport(stdout: string): ProbeReport | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value["readable"])) return null;
  if (!value["readable"].every((one) => typeof one === "string")) return null;
  const db = value["db"];
  if (db !== "authenticated" && db !== "challenged" && db !== "unreachable" && db !== "skipped") {
    return null;
  }
  const writable = value["writable"];
  if (writable !== true && writable !== false && writable !== "skipped") return null;
  if (typeof value["protectedHardlinks"] !== "boolean") return null;
  const unownedProcesses = value["unownedProcesses"];
  if (
    unownedProcesses !== undefined &&
    (typeof unownedProcesses !== "number" ||
      !Number.isSafeInteger(unownedProcesses) ||
      unownedProcesses < 0)
  ) {
    return null;
  }
  return {
    readable: value["readable"],
    db,
    writable,
    protectedHardlinks: value["protectedHardlinks"],
    ...(typeof unownedProcesses === "number" ? { unownedProcesses } : {}),
  };
}

/**
 * What to change when the probe shows the agent is not confined. Null when
 * the probe saw no way in. A database that could not be reached counts as
 * not connected.
 */
export function runAsRefusal(report: ProbeReport): string | null {
  if (report.readable.length > 0) {
    return (
      `the agent can read ${report.readable.join(", ")}. ` +
      "Change those files so only hail can read them (mode 0600, owner hail or root, " +
      "and not group-readable by a group the agent is in)"
    );
  }
  if (report.db === "authenticated") {
    return (
      "the agent can connect to the database as the configured URL user without a password. " +
      "Change pg_hba.conf so that login is not trusted"
    );
  }
  if (report.writable === false) {
    return (
      "the agent cannot write the work root. Create the group hailwork, add both users, " +
      "and chmod 2770 the work root so new directories keep that group"
    );
  }
  if (!report.protectedHardlinks)
    return "the kernel must set /proc/sys/fs/protected_hardlinks to 1";
  return null;
}

/** Home directory from `/etc/passwd` text, or null. */
export function homeFromPasswd(text: string, user: string): string | null {
  return accountFromPasswd(text, "", user)?.home ?? null;
}

export interface OsAccount {
  readonly uid: number;
  readonly gid: number;
  readonly gids: readonly number[];
  readonly home: string;
}

/** uid, primary gid, supplementary groups and home. Null when the user is not in the text. */
export function accountFromPasswd(passwd: string, groups: string, user: string): OsAccount | null {
  if (!isRunUser(user)) return null;
  let uid = -1;
  let gid = -1;
  let home = "";
  for (const line of passwd.split("\n")) {
    const [name, , uidText, gidText, , dir] = line.split(":");
    if (name !== user || dir === undefined || !dir.startsWith("/")) continue;
    uid = Number(uidText);
    gid = Number(gidText);
    home = dir;
    break;
  }
  if (!Number.isInteger(uid) || uid < 0 || !Number.isInteger(gid) || gid < 0) return null;
  const gids = new Set<number>([gid]);
  for (const line of groups.split("\n")) {
    const [name, , gidText, members] = line.split(":");
    if (name === undefined || gidText === undefined || members === undefined) continue;
    if (!members.split(",").includes(user)) continue;
    const groupId = Number(gidText);
    if (Number.isInteger(groupId) && groupId >= 0) gids.add(groupId);
  }
  return { uid, gid, gids: [...gids], home };
}

export { RUN_MARKER_ENV };
