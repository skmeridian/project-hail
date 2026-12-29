import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import {
  RECOVERY_TEXT,
  TEST_ALERT,
  alertStdin,
  commandFileAllowed,
  decide,
  nextWatch,
  parseAlertCommand,
  watchRefused,
  writeState,
  watchOnce,
  parseTimeout,
  alertEnvironment,
} from "../../deploy/systemd/watch.mjs";

const WATCH_PROGRAM = fileURLToPath(new URL("../../deploy/systemd/watch.mjs", import.meta.url));
const runWatch = (env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [WATCH_PROGRAM], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", () => resolve({ code: 1, stderr }));
    child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
  });

const rootFile = { platform: "linux", uid: 0, mode: 0o644, isSymbolicLink: false, isFile: true };

describe("doctor watcher", () => {
  it("alerts once for an outage and once when it recovers", () => {
    assert.deepEqual(decide(null, 1), { state: "firing", send: "alert" });
    assert.deepEqual(decide("firing\n", 1), { state: "firing", send: "none" });
    assert.deepEqual(decide("garbage", 1), { state: "firing", send: "alert" });
    assert.deepEqual(nextWatch("firing", false), { state: "clear", send: "recovery" });
    assert.deepEqual(decide("clear\n", 0), { state: "clear", send: "none" });
    assert.deepEqual(decide("firing\n", 2), { state: "firing", send: "none" });
    assert.equal(alertStdin("alert", "problem disk\n"), "problem disk\n");
    assert.equal(alertStdin("recovery", "ignored"), RECOVERY_TEXT);
    assert.equal(alertStdin("test", "ignored"), TEST_ALERT);
  });

  it("accepts only a root-owned argument list, and refuses Windows", () => {
    assert.equal(watchRefused("win32") === null, false);
    assert.equal(watchRefused("linux"), null);
    assert.equal(commandFileAllowed(rootFile), true);
    assert.equal(commandFileAllowed({ ...rootFile, platform: "win32" }), false);
    assert.equal(commandFileAllowed({ ...rootFile, uid: 1000 }), false);
    assert.equal(commandFileAllowed({ ...rootFile, mode: 0o666 }), false);
    assert.equal(commandFileAllowed({ ...rootFile, isSymbolicLink: true }), false);
    assert.deepEqual(parseAlertCommand('["notify-send","Hail"]'), ["notify-send", "Hail"]);
    assert.equal(parseAlertCommand('"sh -c true"'), null);
    assert.equal(parseAlertCommand('["ok",""]'), null);
    assert.equal(parseAlertCommand('["ok","a\\u0000b"]'), null);
    assert.equal(parseAlertCommand("[]"), null);
  });

  it("writes the state to a temporary name, mode 600, then renames it", async () => {
    const calls: string[] = [];
    await writeState("/var/lib/hail/doctor.state", "firing", {
      unlink: (target) => {
        calls.push(`unlink ${target}`);
        return Promise.resolve();
      },
      write: (target, text) => {
        calls.push(`write ${target} ${text}`);
        return Promise.resolve();
      },
      chmod: (target, mode) => {
        calls.push(`chmod ${String(mode)} ${target}`);
        return Promise.resolve();
      },
      rename: (from, to) => {
        calls.push(`rename ${from} ${to}`);
        return Promise.resolve();
      },
    });
    assert.deepEqual(calls, [
      "unlink /var/lib/hail/doctor.state.partial",
      "write /var/lib/hail/doctor.state.partial firing\n",
      `chmod ${String(0o600)} /var/lib/hail/doctor.state.partial`,
      "rename /var/lib/hail/doctor.state.partial /var/lib/hail/doctor.state",
    ]);
  });

  it("runs the injected flow through healthy, outage, repeat, recovery, retry and unreadable state", async () => {
    let state = "clear\n";
    let code = 0;
    let alertOk = true;
    let alerts = 0;
    let writes = 0;
    let unreadable = false;
    const flow = () =>
      watchOnce({
        doctor: () => Promise.resolve({ code, stdout: "bounded doctor output\n" }),
        readState: () => (unreadable ? Promise.reject(new Error("read")) : Promise.resolve(state)),
        alert: () => {
          alerts += 1;
          return Promise.resolve(alertOk);
        },
        writeState: (next) => {
          state = `${next}\n`;
          writes += 1;
          return Promise.resolve();
        },
      });
    assert.equal((await flow()).send, "none");
    code = 1;
    assert.equal((await flow()).send, "alert");
    assert.equal((await flow()).send, "none");
    code = 0;
    assert.equal((await flow()).send, "recovery");
    code = 1;
    alertOk = false;
    assert.equal((await flow()).ok, false);
    assert.equal((await flow()).ok, false);
    assert.equal(alerts, 4);
    alertOk = true;
    unreadable = true;
    assert.equal((await flow()).send, "alert");
    unreadable = false;
    state = "clear\n";
    code = 124;
    assert.equal((await flow()).send, "alert");
    assert.equal(writes, 4);
  });

  it("uses a 60 second default timeout", () => {
    assert.equal(parseTimeout(undefined), 60_000);
    assert.equal(parseTimeout("5000"), 5000);
    assert.equal(parseTimeout("nonsense"), 60_000);
  });

  it("gives the alert only its base environment and named additions", () => {
    assert.deepEqual(
      alertEnvironment({
        PATH: "/bin",
        HOME: "/home/hail",
        LANG: "C",
        HAIL_DATABASE_URL: "hidden",
        EXTRA: "yes",
        HAIL_ALERT_ENV_ALLOWLIST: "EXTRA",
      }),
      {
        PATH: "/bin",
        HOME: "/home/hail",
        LANG: "C",
        EXTRA: "yes",
      },
    );
  });

  it("runs doctor and alert children, timing out hangs and tolerating an unread stdin", async (t) => {
    if (process.platform === "win32" || process.getuid?.() !== 0)
      return t.skip("watch command files require Linux and root ownership");
    const root = await mkdtemp(path.join(os.tmpdir(), "hail-watch-"));
    const doctor = path.join(root, "doctor");
    const alert = path.join(root, "alert");
    const commandFile = path.join(root, "alert.json");
    const state = path.join(root, "state");
    const marker = path.join(root, "alert-ran");
    await writeFile(doctor, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await writeFile(alert, `#!/bin/sh\nprintf ran > '${marker}'\nexit 0\n`, { mode: 0o700 });
    await chmod(doctor, 0o700);
    await chmod(alert, 0o700);
    await writeFile(commandFile, JSON.stringify([alert]), { mode: 0o600 });
    const base = {
      ...process.env,
      HAIL_DOCTOR: doctor,
      HAIL_ALERT_COMMAND: commandFile,
      HAIL_WATCH_STATE: state,
      HAIL_DOCTOR_TIMEOUT_MS: "1000",
      HAIL_ALERT_TIMEOUT_MS: "1000",
      HOME: "/home/sk/hail-codex-tmp/hail-grok-ops/home",
    };
    const unread = await runWatch(base);
    assert.equal(unread.code, 0);
    assert.equal(await readFile(marker, "utf8"), "ran");

    await writeFile(doctor, "#!/bin/sh\nsleep 300\n", { mode: 0o700 });
    await chmod(doctor, 0o700);
    await rm(state, { force: true });
    const hangingDoctor = await runWatch(base);
    assert.equal(hangingDoctor.code, 0);
    assert.equal((await readFile(state, "utf8")).trim(), "firing");

    await writeFile(doctor, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await chmod(doctor, 0o700);
    await writeFile(alert, "#!/bin/sh\nsleep 300\n", { mode: 0o700 });
    await chmod(alert, 0o700);
    await writeFile(state, "clear\n");
    const hangingAlert = await runWatch(base);
    assert.equal(hangingAlert.code, 1);
    assert.match(hangingAlert.stderr, /alert command failed/u);

    await writeFile(alert, `#!/bin/sh\nprintf ran > '${marker}'\nexit 0\n`, { mode: 0o700 });
    await chmod(alert, 0o700);
    await rm(marker, { force: true });
    await mkdir(state, { recursive: true });
    const unreadable = await runWatch(base);
    assert.equal(unreadable.code, 1);
    assert.match(unreadable.stderr, /watch state could not be/u);
    assert.equal(await readFile(marker, "utf8"), "ran");
    await rm(root, { recursive: true, force: true });
  });
});
