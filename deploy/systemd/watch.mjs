#!/usr/bin/env node
/**
 * The doctor watcher. A systemd timer runs it outside the worker. It is
 * Linux only: the alert command is a root-owned file, and Windows has no
 * such check. `hail doctor` itself runs on Windows.
 *
 * One outage alerts once, and the recovery alerts once. The state file is
 * outside Postgres so a database outage can still alert. `--test` sends one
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

/** What a recovery sends. */
export const RECOVERY_TEXT = "hail watch: the installation recovered\n";

const PROBLEM_TEXT = "hail watch: doctor reported a problem\n";
const DEFAULT_STATE = "/var/lib/hail/doctor.state";
const DEFAULT_TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT = 32_768;

/** Why this program will not run here, or null on Linux. */
export function watchRefused(platform) {
  if (platform === "win32") {
    return "hail watch is Linux only: the alert file must be owned by root, which this system does not check. Run hail doctor --quick yourself.";
  }
  return null;
}

/** Missing, empty and garbage are `clear`. Only the word `firing` is an open outage. */
export function readState(text) {
  if (typeof text !== "string") return "clear";
  return text.trim() === "firing" ? "firing" : "clear";
}

/** The bytes of a state file: one word and a newline. */
export function stateText(state) {
  return state === "firing" ? "firing\n" : "clear\n";
}

/**
 * The next state. A problem while clear alerts once. Ok while firing
 * recovers once. Repeating either sends nothing.
 */
export function nextWatch(state, problem) {
  if (problem && state === "clear") return { state: "firing", send: "alert" };
  if (!problem && state === "firing") return { state: "clear", send: "recovery" };
  return { state, send: "none" };
}

/** `readState` then {@link nextWatch}. A non-zero doctor exit is a problem. */
export function decide(text, exitCode) {
  return nextWatch(readState(text), exitCode !== 0);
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

/** The text an alert receives. A test does not use the doctor's output. */
export function alertStdin(send, doctorStdout) {
  if (send === "test") return TEST_ALERT;
  if (send === "recovery") return RECOVERY_TEXT;
  const text = doctorStdout.length > 0 ? doctorStdout : PROBLEM_TEXT;
  return text.endsWith("\n") ? text : `${text}\n`;
}

/** Writes the state to a temporary name, mode 600, then renames it. A leftover partial is removed first. */
export async function writeState(file, state, io) {
  const partial = `${file}.partial`;
  await io.unlink(partial).catch(() => undefined);
  await io.write(partial, stateText(state));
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
  let current;
  let stateUnreadable = false;
  try {
    current = await io.readState();
  } catch (error) {
    if (error?.code !== "ENOENT") stateUnreadable = true;
    current = null;
  }
  const next = decide(current, result.code);
  if (next.send === "none")
    return { ok: !stateUnreadable, state: next.state, send: next.send, stateUnreadable };
  const sent = await io.alert(next.send, alertStdin(next.send, result.stdout));
  if (!sent) return { ok: false, state: next.state, send: next.send, stateUnreadable };
  await io.writeState(next.state);
  return { ok: !stateUnreadable, state: next.state, send: next.send, stateUnreadable };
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
    if (!sent) process.exitCode = 1;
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
        runChild(doctor, ["doctor", "--quick"], null, {
          timeoutMs: parseTimeout(process.env.HAIL_DOCTOR_TIMEOUT_MS),
          env: process.env,
        }),
      readState: () => readFile(stateFile, "utf8"),
      alert: (send, stdin) => (argv === null ? Promise.resolve(false) : sendAlert(argv, stdin)),
      writeState: (state) =>
        writeState(stateFile, state, { write: writeNew, chmod, rename, unlink }),
    });
  } catch {
    console.error("hail watch: the watch state could not be written");
    process.exitCode = 1;
    return;
  }
  if (!flow.ok && argv === null) {
    console.error("hail watch: the alert command file cannot be used");
    process.exitCode = 1;
    return;
  }
  if (flow.stateUnreadable) {
    console.error("hail watch: the watch state could not be read");
    process.exitCode = 1;
    return;
  }
  if (!flow.ok) {
    console.error("hail watch: the alert command failed");
    process.exitCode = 1;
  }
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
