import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { JOB_LAUNCHER_SCRIPT, wrapInWindowsJob } from "../../../src/runners/process/windowsJob.js";

const host = { SystemRoot: "C:\\Windows", TEMP: "C:\\Temp", TMP: "C:\\Temp" };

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
      "SystemRoot",
      "TEMP",
      "TMP",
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
    ]);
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
