import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  JOB_LAUNCHER_SCRIPT,
  JOB_REFUSED_EXIT_CODE,
  jobUnavailableLine,
  wrapInWindowsJob as wrap,
} from "../../../src/runners/process/windowsJob.js";
import type { StartPlan } from "../../../src/runners/process/windowsJob.js";

const host = { SystemRoot: "C:\\Windows", TEMP: "C:\\Temp", TMP: "C:\\Temp" };
const wrapInWindowsJob = (plan: StartPlan, hostEnv: typeof host): StartPlan =>
  wrap(plan, hostEnv, { nonce: "nonce-1", mode: "required" });

describe("wrapInWindowsJob", () => {
  it("starts the launcher with the script encoded, never with caller text on its command line", () => {
    const wrapped = wrapInWindowsJob(
      { file: "C:\\tools\\widget.exe", args: ["two words", 'quo"te'], verbatim: false, env: {} },
      host,
    );
    assert.equal(wrapped.file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    assert.equal(wrapped.verbatim, false);
    const encoded = wrapped.args.at(-1) ?? "";
    assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), JOB_LAUNCHER_SCRIPT);
    assert.ok(!wrapped.args.join(" ").includes("widget"));
    assert.equal(wrapped.env["HAIL_JOB_FILE"], "C:\\tools\\widget.exe");
    assert.equal(wrapped.env["HAIL_JOB_ARGS"], '"two words" "quo\\"te"');
  });

  it("passes an already quoted command line through unchanged", () => {
    const wrapped = wrapInWindowsJob(
      { file: "cmd.exe", args: ["/d", "/s", "/c", '"x.cmd ^"a^"'], verbatim: true, env: {} },
      host,
    );
    assert.equal(wrapped.env["HAIL_JOB_ARGS"], '/d /s /c "x.cmd ^"a^"');
  });

  it("lends what the launcher needs and has it removed again before the command starts", () => {
    const bare = wrapInWindowsJob({ file: "w.exe", args: [], verbatim: false, env: {} }, host);
    assert.equal(bare.env["SystemRoot"], "C:\\Windows");
    assert.deepEqual(bare.env["HAIL_JOB_DROP"]?.split(";"), [
      "HAIL_JOB_FILE",
      "HAIL_JOB_ARGS",
      "HAIL_JOB_DROP",
      "HAIL_JOB_NONCE",
      "HAIL_JOB_MODE",
      "SystemRoot",
      "TEMP",
      "TMP",
      "HOMEDRIVE",
      "HOMEPATH",
      "LOGONSERVER",
      "PATH",
      "SYSTEMDRIVE",
      "USERDOMAIN",
      "USERNAME",
      "USERPROFILE",
      "WINDIR",
      "PSModulePath",
    ]);

    const own = wrapInWindowsJob(
      {
        file: "w.exe",
        args: [],
        verbatim: false,
        env: {
          systemroot: "D:\\Win",
          TEMP: "D:\\job\\tmp",
          TMP: "D:\\job\\tmp",
          PSModulePath: "D:\\m",
        },
      },
      host,
    );
    assert.equal(own.env["TEMP"], "D:\\job\\tmp", "the child's own value is kept");
    assert.deepEqual(own.env["HAIL_JOB_DROP"]?.split(";"), [
      "HAIL_JOB_FILE",
      "HAIL_JOB_ARGS",
      "HAIL_JOB_DROP",
      "HAIL_JOB_NONCE",
      "HAIL_JOB_MODE",
      // What the runtime would add from the host when the child's environment lacks it.
      "HOMEDRIVE",
      "HOMEPATH",
      "LOGONSERVER",
      "PATH",
      "SYSTEMDRIVE",
      "USERDOMAIN",
      "USERNAME",
      "USERPROFILE",
      "WINDIR",
    ]);
  });

  it("refuses to start the command without a job object unless told otherwise", () => {
    // The refusal sits between the failed job and the start of the command.
    const refusal = JOB_LAUNCHER_SCRIPT.indexOf(`exit ${String(JOB_REFUSED_EXIT_CODE)}`);
    assert.ok(refusal > JOB_LAUNCHER_SCRIPT.indexOf("AssignProcessToJobObject("));
    assert.ok(refusal < JOB_LAUNCHER_SCRIPT.indexOf("[System.Diagnostics.Process]::Start("));
    const plan = { file: "w.exe", args: [], verbatim: false, env: {} };
    assert.equal(
      wrap(plan, host, { nonce: "n", mode: "required" }).env["HAIL_JOB_MODE"],
      "required",
    );
    assert.equal(
      wrap(plan, host, { nonce: "n", mode: "best-effort" }).env["HAIL_JOB_MODE"],
      "best-effort",
    );
  });

  it("gives every run its own notice line, and hides the nonce from the command", () => {
    const plan = { file: "w.exe", args: [], verbatim: false, env: {} };
    const wrapped = wrap(plan, host, { nonce: "4f1c-nonce", mode: "required" });
    assert.equal(wrapped.env["HAIL_JOB_NONCE"], "4f1c-nonce");
    assert.ok(wrapped.env["HAIL_JOB_DROP"]?.split(";").includes("HAIL_JOB_NONCE"));
    assert.ok(!wrapped.args.join(" ").includes("4f1c-nonce"), "not on the command line either");
    assert.equal(jobUnavailableLine("4f1c-nonce"), "hail-job: unavailable 4f1c-nonce");
    assert.notEqual(jobUnavailableLine("a"), jobUnavailableLine("b"));
  });

  it("asks for kill-on-close and exits with the command's code", () => {
    assert.match(JOB_LAUNCHER_SCRIPT, /0x2000/u);
    assert.match(
      JOB_LAUNCHER_SCRIPT,
      /AssignProcessToJobObject\(\$job, \$kernel::GetCurrentProcess\(\)\)/u,
    );
    assert.doesNotMatch(
      JOB_LAUNCHER_SCRIPT,
      /Add-Type|New-Object/u,
      "no cmdlet, so no module load",
    );
    assert.match(JOB_LAUNCHER_SCRIPT, /exit \$child\.ExitCode/u);
  });
});
