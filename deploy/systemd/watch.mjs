#!/usr/bin/env node
/**
 * The doctor watcher. A systemd timer runs it outside the worker. It is
 * Linux only: the alert command is a root-owned file, and Windows has no
 * such check. `hail doctor` itself runs on Windows.
 *
 * Problem ids alert separately, after confirmation, and recover separately.
 * The state file is outside Postgres so a database outage can still alert. `--test` sends one
 * alert and does not read or write that file.
 */
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { chmod, lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { clearTimeout, setTimeout } from "node:timers";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** What a test alert sends. It does not depend on the doctor. */
export const TEST_ALERT = "hail watch: test alert\n";

/** What a successful doctor look sends to the optional sign-of-life command. */
export const SIGN_OF_LIFE_TEXT = "hail watch: doctor ran\n";

const DEFAULT_STATE = "/var/lib/hail/doctor.state";
const DEFAULT_TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT = 1024 * 1024;
const REPEAT_MS = 24 * 60 * 60 * 1000;

/** Why this program will not run here, or null on Linux. */
export function watchRefused(platform) {
  if (platform === "win32") {
    return "hail watch is Linux only: the alert file must be owned by root, which this system does not check. Run hail doctor --quick yourself.";
  }
  return null;
}

/**
 * Whether the alert file may be used. It has to be a regular file, owned by
 * root, and not writable by group or others. A link is refused.
 */
export function commandFileAllowed(facts) {
  if (facts.platform === "win32") return false;
  if (facts.uid !== 0) return false;
  if ((facts.mode & 0o022) !== 0) return false;
  if (facts.isSymbolicLink || !facts.isFile) return false;
  return true;
}

/** A JSON array of non-empty strings. A shell string, a hole and a NUL are refused. */
export function parseAlertCommand(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length === 0) return null;
  const argv = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.includes("\u0000")) return null;
    argv.push(item);
  }
  return argv;
}

/** Parse the watch state. Missing, old and damaged state files start cleanly. */
export function readWatchState(text) {
  if (typeof text !== "string") return { entries: {} };
  try {
    const value = JSON.parse(text);
    if (
      typeof value !== "object" ||
      value === null ||
      typeof value.entries !== "object" ||
      value.entries === null
    )
      return { entries: {} };
    const entries = {};
    for (const [id, item] of Object.entries(value.entries)) {
      if (typeof item !== "object" || item === null) continue;
      const looks = Number.isSafeInteger(item.looks) && item.looks > 0 ? item.looks : 0;
      const lastMessageAt = Number.isSafeInteger(item.lastMessageAt) ? item.lastMessageAt : null;
      if (looks > 0 || lastMessageAt !== null) entries[id] = { looks, lastMessageAt };
    }
    return { entries };
  } catch {
    return { entries: {} };
  }
}

/** The state file contains only problem ids, counters and times. */
export function watchStateText(state) {
  return `${JSON.stringify(state)}\n`;
}

/** The lines the doctor checked, or `readable: false` when it did not finish or gave no JSON. */
export function doctorProblems(result) {
  if (result.code !== 0 && result.code !== 1) return { readable: false, checks: [] };
  let value;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    value = null;
  }
  if (typeof value !== "object" || value === null || !Array.isArray(value.checks)) {
    return { readable: false, checks: [] };
  }
  const checks = value.checks.filter(
    (check) =>
      typeof check === "object" &&
      check !== null &&
      ["ok", "warning", "problem"].includes(check.level) &&
      check.notChecked !== true &&
      typeof check.id === "string" &&
      (check.about === undefined ||
        (Array.isArray(check.about) &&
          check.about.every(
            (item) =>
              typeof item === "object" &&
              item !== null &&
              typeof item.kind === "string" &&
              typeof item.value === "string",
          ))) &&
      /^[a-z][a-z0-9-]{0,31}$/u.test(check.id),
  );
  return { readable: true, checks };
}

/** The watcher's own line for a doctor that could not be run or read. */
const DOCTOR_ID = "doctor";

function aboutText(check) {
  const about = (check.about ?? []).map((item) => item.value).join(", ");
  return about === "" ? "" : ` (${about})`;
}

/**
 * Advance one look and return every per-id alert and recovery message. When
 * the state cannot be kept, `remembers` is false: the looks cannot be counted
 * then, so a problem is told at once.
 */
export function decideDoctor(state, result, now, remembers = true) {
  const previous = state.entries;
  const parsed = doctorProblems(result);
  // Nothing is known about the other checks then, so their entries stay as they are.
  const checks = parsed.readable
    ? [...parsed.checks, { id: DOCTOR_ID, level: "ok" }]
    : [
        {
          id: DOCTOR_ID,
          level: "problem",
          detail: "hail doctor did not finish or gave no readable answer. Run it by hand",
        },
      ];
  const keyOf = (check) =>
    check.about === undefined || check.about.length === 0
      ? check.id
      : `${check.id}:${JSON.stringify(check.about)}`;
  const current = new Map(checks.map((check) => [keyOf(check), check]));
  const entries = { ...previous };
  const messages = [];
  for (const [id, old] of Object.entries(previous)) {
    // One line that names nothing speaks for everything its id was a problem about.
    const check = current.get(id) ?? current.get(id.split(":", 1)[0]);
    if (check === undefined || check.level === "problem") continue;
    if (old.lastMessageAt === null) {
      // Never told, and gone at the next look: the count starts again.
      delete entries[id];
      continue;
    }
    messages.push({
      id,
      kind: "recovery",
      text:
        check.level === "ok"
          ? `hail watch: ${check.id}${aboutText(check)} recovered\n`
          : `hail watch: ${check.id}${aboutText(check)} is no longer urgent, but not right yet: ${String(check.detail ?? "see hail doctor")}\n`,
    });
  }
  for (const [id, check] of current) {
    if (check.level !== "problem") continue;
    const old = previous[id] ?? { looks: 0, lastMessageAt: null };
    const looks = old.looks + 1;
    const immediate = check.id === "database" || check.id === "config";
    // A time in the future comes from a clock that was wrong once; it must not silence the repeat.
    const repeat =
      old.lastMessageAt !== null &&
      (old.lastMessageAt > now || now - old.lastMessageAt >= REPEAT_MS);
    const firstAlert = old.lastMessageAt === null && (immediate || !remembers || looks >= 2);
    const shouldSend = firstAlert || repeat;
    const detail =
      typeof check.detail === "string" ? check.detail : `doctor check ${id} is a problem`;
    if (shouldSend)
      messages.push({ id, kind: "problem", text: `${check.id}${aboutText(check)}: ${detail}\n` });
    entries[id] = { looks, lastMessageAt: old.lastMessageAt };
  }
  return { state: { entries }, messages };
}

/** Writes the state to a temporary name, mode 600, then renames it. A leftover partial is removed first. */
export async function writeState(file, state, io) {
  const partial = `${file}.partial`;
  await io.unlink(partial).catch(() => undefined);
  await io.write(partial, state);
  await io.chmod(partial, 0o600).catch(() => undefined);
  try {
    await io.rename(partial, file);
  } catch (error) {
    await io.unlink(partial).catch(() => undefined);
    throw error;
  }
}

export function parseTimeout(raw) {
  if (raw === undefined || raw === "") return DEFAULT_TIMEOUT_MS;
  if (!/^\d+$/u.test(raw)) return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  return value >= 1000 && value <= 15 * 60_000 ? value : DEFAULT_TIMEOUT_MS;
}

function runChild(executable, args, stdin, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: [stdin === null ? "ignore" : "pipe", "pipe", "ignore"],
      env: options.env,
    });
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") });
    };
    child.stdout.on("data", (chunk) => {
      const rest = OUTPUT_LIMIT - size;
      if (rest > 0) chunks.push(chunk.subarray(0, rest));
      size += Math.min(chunk.length, Math.max(rest, 0));
    });
    child.stdin?.on("error", () => {
      // A closed input is not an alert failure; the child exit status decides.
    });
    child.on("error", () => finish(1));
    child.on("close", (code) => finish(code ?? 1));
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGTERM");
        } catch {
          /* exited */
        }
        setTimeout(() => {
          try {
            process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
          } catch {
            /* exited */
          }
        }, 1000).unref();
      }
      finish(124);
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref();
    if (stdin !== null) child.stdin.end(stdin);
  });
}

async function readCommand(file) {
  let stat;
  try {
    stat = await lstat(file);
  } catch {
    return null;
  }
  const allowed = commandFileAllowed({
    platform: process.platform,
    uid: stat.uid,
    mode: stat.mode,
    isSymbolicLink: stat.isSymbolicLink(),
    isFile: stat.isFile(),
  });
  if (!allowed) return null;
  try {
    return parseAlertCommand(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

export function alertEnvironment(source) {
  const allowed = (source.HAIL_ALERT_ENV_ALLOWLIST ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const env = {};
  for (const key of ["PATH", "HOME", "LANG", ...allowed]) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function sendAlert(argv, stdin) {
  const env = alertEnvironment(process.env);
  const result = await runChild(argv[0], argv.slice(1), stdin, {
    env,
    timeoutMs: parseTimeout(process.env.HAIL_ALERT_TIMEOUT_MS),
  });
  return result.code === 0;
}

export async function watchOnce(io) {
  const result = await io.doctor();
  const parsed = doctorProblems(result);
  let current;
  let stateUnreadable = false;
  try {
    current = await io.readState();
  } catch (error) {
    if (error?.code !== "ENOENT") stateUnreadable = true;
    current = null;
  }
  let state;
  try {
    state = readWatchState(current);
  } catch {
    state = { entries: {} };
  }
  const now = io.now?.() ?? Date.now();
  let next = decideDoctor(state, result, now);
  const store = () =>
    io.writeState(watchStateText(next.state)).then(
      () => true,
      () => false,
    );
  // A file that is there but cannot be read is left alone: it still knows what is open.
  let stored = !stateUnreadable && (await store());
  if (!stored) next = decideDoctor(state, result, now, false);
  let delivered = true;
  for (const message of next.messages) {
    const sent = await io.alert(message.kind, message.text).catch(() => false);
    if (!sent) delivered = false;
    else if (message.kind === "recovery") delete next.state.entries[message.id];
    else {
      const entry = next.state.entries[message.id];
      if (entry !== undefined) next.state.entries[message.id] = { ...entry, lastMessageAt: now };
    }
  }
  if (next.messages.length > 0 && !stateUnreadable) stored = (await store()) && stored;
  // The sign is the only other way to notice that alerts do not get out.
  if (parsed.readable && delivered && io.signOfLife !== undefined)
    await io.signOfLife(SIGN_OF_LIFE_TEXT).catch(() => false);
  return {
    ok: delivered && stored && !stateUnreadable,
    state: next.state,
    send: next.messages[0]?.kind ?? "none",
    stateUnreadable,
    stored,
    delivered,
  };
}

async function main() {
  const refused = watchRefused(process.platform);
  if (refused !== null) {
    console.error(refused);
    process.exitCode = 1;
    return;
  }
  const commandPath = process.env.HAIL_ALERT_COMMAND;
  const argv =
    commandPath === undefined || commandPath === "" ? null : await readCommand(commandPath);
  if (process.argv.includes("--test")) {
    if (argv === null) {
      console.error("hail watch: the alert command file cannot be used");
      process.exitCode = 1;
      return;
    }
    const sent = await sendAlert(argv, TEST_ALERT);
    if (!sent) {
      console.error("hail watch: the alert command failed");
      process.exitCode = 1;
    }
    return;
  }
  const doctor =
    process.env.HAIL_DOCTOR === undefined || process.env.HAIL_DOCTOR === ""
      ? "hail"
      : process.env.HAIL_DOCTOR;
  const stateFile =
    process.env.HAIL_WATCH_STATE === undefined || process.env.HAIL_WATCH_STATE === ""
      ? DEFAULT_STATE
      : process.env.HAIL_WATCH_STATE;
  let flow;
  try {
    flow = await watchOnce({
      doctor: () =>
        runChild(doctor, ["doctor", "--quick", "--json"], null, {
          timeoutMs: parseTimeout(process.env.HAIL_DOCTOR_TIMEOUT_MS),
          env: process.env,
        }),
      readState: () => readFile(stateFile, "utf8"),
      alert: (send, stdin) => (argv === null ? Promise.resolve(false) : sendAlert(argv, stdin)),
      ...(argv === null ||
      process.env.HAIL_SIGN_OF_LIFE_COMMAND === undefined ||
      process.env.HAIL_SIGN_OF_LIFE_COMMAND === ""
        ? {}
        : {
            signOfLife: async (stdin) => {
              const signArgv = await readCommand(process.env.HAIL_SIGN_OF_LIFE_COMMAND);
              return signArgv !== null && (await sendAlert(signArgv, stdin));
            },
          }),
      writeState: (state) =>
        writeState(stateFile, state, { write: writeNew, chmod, rename, unlink }),
    });
  } catch {
    console.error("hail watch: the watch state could not be written");
    process.exitCode = 1;
    return;
  }
  if (flow.ok) return;
  if (!flow.delivered)
    console.error(
      argv === null
        ? "hail watch: the alert command file cannot be used"
        : "hail watch: the alert command failed",
    );
  if (flow.stateUnreadable) console.error("hail watch: the watch state could not be read");
  else if (!flow.stored) console.error("hail watch: the watch state could not be written");
  process.exitCode = 1;
}

async function writeNew(target, text) {
  const file = await open(target, "wx", 0o600);
  try {
    await file.writeFile(text, "utf8");
  } finally {
    await file.close();
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main().catch(() => {
    console.error("hail watch: the watch state could not be written");
    process.exitCode = 1;
  });
}
