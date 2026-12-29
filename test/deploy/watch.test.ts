import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import {
  TEST_ALERT,
  decideDoctor,
  commandFileAllowed,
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
  it("defines a stable test alert", () => assert.equal(TEST_ALERT, "hail watch: test alert\n"));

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
      "write /var/lib/hail/doctor.state.partial firing",
      `chmod ${String(0o600)} /var/lib/hail/doctor.state.partial`,
      "rename /var/lib/hail/doctor.state.partial /var/lib/hail/doctor.state",
    ]);
  });

  it("persists real watcher state across confirmations, daily repeats, and recovery", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hail-watch-state-"));
    const stateFile = path.join(root, "state");
    let stdout = JSON.stringify({
      checks: [{ id: "disk", level: "problem", detail: "down", about: [] }],
    });
    let now = 1_000;
    const messages: string[] = [];
    const flow = () =>
      watchOnce({
        doctor: () => Promise.resolve({ code: stdout.includes('"problem"') ? 1 : 0, stdout }),
        readState: () =>
          readFile(stateFile, "utf8").catch((error: NodeJS.ErrnoException) =>
            error.code === "ENOENT" ? Promise.resolve(null) : Promise.reject(error),
          ),
        alert: (_kind, message) => {
          messages.push(message);
          return Promise.resolve(true);
        },
        writeState: (text) =>
          writeState(stateFile, text, {
            write: async (target, content) =>
              writeFile(target, content, { flag: "wx", mode: 0o600 }),
            chmod,
            rename,
            unlink,
          }),
        now: () => now,
      });
    await flow();
    assert.equal(messages.length, 0, "noncritical problem waits for confirmation");
    await flow();
    assert.equal(messages.length, 1, "second look confirms the problem");
    await flow();
    assert.equal(messages.length, 1, "third look does not repeat a fresh alert");
    assert.match(await readFile(stateFile, "utf8"), /disk/u);
    now += 24 * 60 * 60 * 1000;
    await flow();
    assert.equal(messages.length, 2, "open problems repeat after one day");
    stdout = JSON.stringify({ checks: [{ id: "disk", level: "ok", detail: "up", about: [] }] });
    await flow();
    assert.match(messages.at(-1) ?? "", /recovered/u);
    await rm(root, { recursive: true, force: true });
  });

  it("retains successful alerts and retries only failed messages on the next look", async () => {
    let state: string | null = null;
    const seen: string[] = [];
    const output = JSON.stringify({
      checks: [
        { id: "database", level: "problem", detail: "db", about: [] },
        { id: "disk", level: "problem", detail: "disk", about: [] },
      ],
    });
    const flow = (succeed: (text: string) => boolean) =>
      watchOnce({
        doctor: () => Promise.resolve({ code: 1, stdout: output }),
        readState: () => Promise.resolve(state),
        alert: (_kind, message) => {
          seen.push(message);
          return Promise.resolve(succeed(message));
        },
        writeState: (value) => {
          state = value;
          return Promise.resolve();
        },
        now: () => 5,
      });
    await flow((message) => message.startsWith("database:"));
    const saved = JSON.parse(state ?? "{}") as {
      entries: Record<string, { lastMessageAt: number | null }>;
    };
    assert.equal(saved.entries["database"]?.lastMessageAt, 5);
    assert.equal(saved.entries["disk"]?.lastMessageAt, null);
    const before = seen.length;
    await flow(() => true);
    assert.equal(seen.length - before, 1);
    assert.match(seen.at(-1) ?? "", /^disk:/u);
  });

  it("retries a failed recovery on the next look", async () => {
    let state: string | null = null;
    let healthy = false;
    let recoveries = 0;
    const flow = (sendRecovery: boolean) =>
      watchOnce({
        doctor: () =>
          Promise.resolve({
            code: healthy ? 0 : 1,
            stdout: JSON.stringify({
              checks: [{ id: "database", level: healthy ? "ok" : "problem", detail: "db" }],
            }),
          }),
        readState: () => Promise.resolve(state),
        alert: (kind) => {
          if (kind === "recovery") recoveries += 1;
          return Promise.resolve(kind !== "recovery" || sendRecovery);
        },
        writeState: (text) => {
          state = text;
          return Promise.resolve();
        },
        now: () => 42,
      });
    await flow(true);
    healthy = true;
    assert.equal((await flow(false)).ok, false);
    assert.match(state ?? "", /database/u);
    assert.equal((await flow(true)).ok, true);
    assert.equal(recoveries, 2);
    assert.doesNotMatch(state ?? "", /database/u);
  });

  it("sends sign-of-life after alert processing and state saving, ignoring its failure", async () => {
    const order: string[] = [];
    const result = await watchOnce({
      doctor: () =>
        Promise.resolve({
          code: 1,
          stdout: JSON.stringify({ checks: [{ id: "database", level: "problem" }] }),
        }),
      readState: () => Promise.resolve(null),
      alert: () => {
        order.push("alert");
        return Promise.resolve(true);
      },
      writeState: () => {
        order.push("save");
        return Promise.resolve();
      },
      signOfLife: () => {
        order.push("sign");
        return Promise.resolve(false);
      },
    });
    assert.deepEqual(order, ["save", "alert", "save", "sign"]);
    assert.equal(result.ok, true);
  });

  it("keys shared check ids by their about value and requires an explicit checked recovery", async () => {
    let state: string | null = null;
    const messages: string[] = [];
    let stdout = JSON.stringify({
      checks: [
        {
          id: "events",
          level: "problem",
          detail: "down",
          about: [{ kind: "repo", value: "octo-org/widgets" }],
        },
      ],
    });
    const flow = () =>
      watchOnce({
        doctor: () => Promise.resolve({ code: 1, stdout }),
        readState: () => Promise.resolve(state),
        alert: (_kind, text) => {
          messages.push(text);
          return Promise.resolve(true);
        },
        writeState: (text) => {
          state = text;
          return Promise.resolve();
        },
        now: () => 99,
      });
    await flow();
    await flow();
    stdout = JSON.stringify({
      checks: [
        {
          id: "events",
          level: "problem",
          detail: "down",
          about: [{ kind: "repo", value: "octo-org/gadgets" }],
        },
      ],
    });
    await flow();
    await flow();
    assert.equal(messages.length, 2);
    stdout = JSON.stringify({
      checks: [
        {
          id: "events",
          level: "problem",
          notChecked: true,
          about: [{ kind: "repo", value: "octo-org/widgets" }],
        },
      ],
    });
    await flow();
    assert.equal(
      messages.some((message) => /recovered/u.test(message)),
      false,
    );
    stdout = JSON.stringify({
      checks: [{ id: "events", level: "ok", about: [{ kind: "repo", value: "octo-org/widgets" }] }],
    });
    await flow();
    assert.equal(
      messages.some((message) => /events.*recovered/u.test(message)),
      true,
    );
  });

  it("runs the injected flow through healthy, outage, repeat, recovery, retry and unreadable state", async () => {
    let state: string | null = null;
    let code = 0;
    let alertOk = true;
    let alerts = 0;
    let writes = 0;
    let unreadable = false;
    const flow = () =>
      watchOnce({
        doctor: () =>
          Promise.resolve({
            code,
            stdout: JSON.stringify({
              checks:
                code === 1
                  ? [{ id: "config", level: "problem", detail: "config failed" }]
                  : [{ id: "config", level: "ok", detail: "config valid" }],
            }),
          }),
        readState: () => (unreadable ? Promise.reject(new Error("read")) : Promise.resolve(state)),
        alert: () => {
          alerts += 1;
          return Promise.resolve(alertOk);
        },
        writeState: (next) => {
          state = next;
          writes += 1;
          return Promise.resolve();
        },
        now: () => 1_000,
      });
    assert.equal((await flow()).send, "none");
    code = 1;
    assert.equal((await flow()).send, "problem");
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
    assert.equal((await flow()).send, "problem");
    unreadable = false;
    state = null;
    code = 124;
    assert.equal((await flow()).send, "none");
    // Saved once before the alerts, and again after each look that had one; never over a file that could not be read.
    assert.equal(writes, 11);
  });

  it("alerts by doctor problem id after two looks, repeats daily, and reports each recovery", async () => {
    let state: string | null = null;
    let now = 1_000_000;
    let stdout = JSON.stringify({
      checks: [
        { id: "database", level: "problem", detail: "db down" },
        { id: "disk", level: "problem", detail: "disk low" },
      ],
    });
    let code = 1;
    const messages: string[] = [];
    const flow = () =>
      watchOnce({
        doctor: () => Promise.resolve({ code, stdout }),
        readState: () => Promise.resolve(state),
        alert: (_send, message) => {
          messages.push(message);
          return Promise.resolve(true);
        },
        writeState: (next) => {
          state = next;
          return Promise.resolve();
        },
        now: () => now,
      });
    await flow();
    assert.equal(messages.length, 1, "database is immediate");
    await flow();
    assert.equal(messages.length, 2, "disk alerts after its second look");
    now += 24 * 60 * 60 * 1000;
    await flow();
    assert.equal(messages.length, 4, "each open id repeats daily");
    stdout = JSON.stringify({
      checks: [
        { id: "database", level: "ok", detail: "up" },
        { id: "disk", level: "ok", detail: "up" },
      ],
    });
    code = 0;
    await flow();
    assert.match(messages.at(-1) ?? "", /disk.*recovered|recovered.*disk/iu);
    assert.equal(messages.length, 6, "each cleared problem reports recovery");
  });

  it("alerts when the doctor itself fails, keeps what is open, and counts only looks in a row", async () => {
    let state: string | null = null;
    let now = 0;
    const answer = (checks: readonly object[]) => ({ code: 1, stdout: JSON.stringify({ checks }) });
    const broken = { code: 124, stdout: "" };
    let result = answer([{ id: "database", level: "problem", detail: "db down" }]);
    const sent: string[] = [];
    const look = async () => {
      now += 300_000;
      await watchOnce({
        doctor: () => Promise.resolve(result),
        readState: () => Promise.resolve(state),
        alert: (_kind, text) => {
          sent.push(text.split(":").slice(0, 2).join(":").trim());
          return Promise.resolve(true);
        },
        writeState: (next) => {
          state = next;
          return Promise.resolve();
        },
        now: () => now,
      });
    };
    await look();
    assert.deepEqual(sent, ["database: db down"]);
    result = broken;
    await look();
    assert.equal(sent.length, 1, "one failed look may be a restart");
    await look();
    assert.equal(sent.length, 2);
    assert.match(sent[1] ?? "", /^doctor: hail doctor did not finish/u);
    result = answer([{ id: "database", level: "problem", detail: "db down" }]);
    await look();
    assert.deepEqual(sent.slice(2), ["hail watch: doctor recovered"]);

    const disk = (level: string) =>
      answer([
        { id: "database", level: "problem", detail: "db down" },
        { id: "disk", level, detail: "disk" },
      ]);
    for (const level of ["problem", "ok", "problem"]) {
      result = disk(level);
      await look();
    }
    assert.equal(sent.length, 3, "two looks that are not in a row do not alert");
    result = disk("problem");
    await look();
    assert.equal(sent.at(-1), "disk: disk");
  });

  it("tells a problem at once when the state cannot be kept, and holds the sign of life back when an alert does not get out", async () => {
    const problem = { checks: [{ id: "disk", level: "problem", detail: "disk low" }] };
    for (const [writes, reads, alerts] of [
      [false, true, true],
      [true, false, true],
      [false, true, false],
    ]) {
      let sent = 0;
      let signs = 0;
      let written = 0;
      const flow = await watchOnce({
        doctor: () => Promise.resolve({ code: 1, stdout: JSON.stringify(problem) }),
        readState: () => (reads ? Promise.resolve(null) : Promise.reject(new Error("read"))),
        alert: () => {
          sent += 1;
          return Promise.resolve(alerts === true);
        },
        writeState: () => {
          written += 1;
          return writes === true ? Promise.resolve() : Promise.reject(new Error("disk full"));
        },
        now: () => 1_000,
        signOfLife: () => {
          signs += 1;
          return Promise.resolve(true);
        },
      });
      assert.equal(sent, 1);
      assert.equal(signs, alerts === true ? 1 : 0);
      assert.equal(flow.ok, false);
      if (reads !== true) assert.equal(written, 0, "an unreadable file is not replaced");
    }
    const open = { entries: { disk: { looks: 3, lastMessageAt: 1_000 } } };
    const level = (name: string) =>
      decideDoctor(
        open,
        {
          code: 0,
          stdout: JSON.stringify({ checks: [{ id: "disk", level: name, detail: "low" }] }),
        },
        2_000,
      ).messages[0]?.text;
    assert.match(level("ok") ?? "", /disk recovered/u);
    assert.match(level("warning") ?? "", /disk is no longer urgent, but not right yet: low/u);
  });

  it("repeats when the last message lies in the future, and closes what one plain line covers", () => {
    const doctor = (check: object) => ({ code: 1, stdout: JSON.stringify({ checks: [check] }) });
    const about = [{ kind: "repo", value: "octo-org/widgets" }];
    const key = `events:${JSON.stringify(about)}`;
    const state = { entries: { [key]: { looks: 5, lastMessageAt: 9_000 } } };
    const problem = doctor({ id: "events", level: "problem", detail: "silent", about });
    assert.equal(decideDoctor(state, problem, 1_000).messages[0]?.kind, "problem");
    assert.equal(decideDoctor(state, problem, 9_500).messages.length, 0);
    const fine = decideDoctor(state, doctor({ id: "events", level: "ok", detail: "ok" }), 9_500);
    assert.deepEqual(
      fine.messages.map((message) => [message.id, message.kind]),
      [[key, "recovery"]],
    );
  });

  it("does not sign a look when doctor output is unreadable", async () => {
    let signed = false;
    await watchOnce({
      doctor: () => Promise.resolve({ code: 124, stdout: "" }),
      readState: () => Promise.resolve(null),
      alert: () => Promise.resolve(true),
      writeState: () => Promise.resolve(),
      signOfLife: (message) => {
        signed = message.includes("doctor ran");
        return Promise.resolve(true);
      },
    });
    assert.equal(signed, false);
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
