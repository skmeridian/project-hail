import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  linkSync,
  writeFileSync,
  chmodSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { encodeFrame, parseProbeReport } from "../../../src/runners/process/runAs.js";
import { callRunAs } from "../../../src/runners/process/runAsCall.js";
import { shareAgentTree, shareHostObjects } from "../../../src/workspace/agentTree.js";

const account = process.env["HAIL_TEST_RUN_AS"];
// The sudo rule allows the launcher only, so nothing else can be tried here:
// with an account named, the tests run and fail when the rule does not work.
const available = process.platform === "linux" && account !== undefined;
const node = process.execPath;
const launcher = path.resolve("dist/runners/process/runAsLauncher.js");

function invoke(frame: Parameters<typeof encodeFrame>[0]): {
  code: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync("sudo", ["-n", "-u", account ?? "", "--", node, launcher], {
    input: encodeFrame(frame),
    encoding: "utf8",
    timeout: 15_000,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function runCommand(
  frame: Extract<Parameters<typeof encodeFrame>[0], { op: "run" }>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return callRunAs({
    user: account ?? "",
    frame,
    nodePath: node,
    launcherPath: launcher,
    timeoutMs: 15_000,
  });
}

function startLongRun(marker: string): ChildProcessWithoutNullStreams {
  const child = spawn("sudo", ["-n", "-u", account ?? "", "--", node, launcher], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.write(
    encodeFrame({
      op: "run",
      command: node,
      args: ["-e", "setInterval(()=>{},1000)"],
      cwd: "/tmp",
      env: [["PATH", "/usr/bin:/bin"]],
      marker,
    }),
  );
  return child;
}

async function waitForMarker(marker: string, present: boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = invoke({ op: "find", marker });
    if (result.stdout.trim().length > 0 === present) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`marker ${present ? "did not appear" : "did not disappear"}`);
}

describe("run_as Linux integration", { skip: !available }, () => {
  it("keeps markers independent and reaps on pipe close or worker death", async () => {
    const firstMarker = `run-${process.pid}-first`;
    const secondMarker = `run-${process.pid}-second`;
    const first = startLongRun(firstMarker);
    const second = startLongRun(secondMarker);
    try {
      await waitForMarker(firstMarker, true);
      await waitForMarker(secondMarker, true);
      assert.equal(invoke({ op: "reap", marker: firstMarker }).code, 0);
      await waitForMarker(firstMarker, false);
      await waitForMarker(secondMarker, true);
      second.stdin.end();
      await new Promise<void>((resolve) => second.once("exit", () => resolve()));
      await waitForMarker(secondMarker, false);

      const thirdMarker = `run-${process.pid}-worker-kill`;
      const third = startLongRun(thirdMarker);
      await waitForMarker(thirdMarker, true);
      third.kill("SIGKILL");
      await waitForMarker(thirdMarker, false);
    } finally {
      first.stdin.destroy();
      second.stdin.destroy();
      first.kill("SIGKILL");
      second.kill("SIGKILL");
    }
  });

  it("covers file isolation, run IO, markers, open, links and shared-checkout commits", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "hail-run-as-it-"));
    try {
      const secret = path.join(root, "secret");
      writeFileSync(secret, "private");
      chmodSync(secret, 0o600);
      assert.equal(
        invoke({ op: "probe", paths: [secret], writeDir: root }).stdout.includes(secret),
        false,
      );
      chmodSync(root, 0o2777);
      const marker = `run-${process.pid}-a`;
      const run = await runCommand({
        op: "run",
        command: node,
        args: [
          "--input-type=commonjs",
          "-e",
          "process.stdout.write(process.env.RUN_SENT+'|');process.stdout.write(require('fs').readFileSync(0,'utf8'));process.exit(7)",
        ],
        cwd: root,
        env: [
          ["PATH", process.env["PATH"] ?? "/usr/bin:/bin"],
          ["RUN_SENT", "env-ok"],
        ],
        stdin: "stdin-ok",
        marker,
      });
      assert.equal(run.code, 7);
      assert.match(run.stdout, /env-ok\|stdin-ok/u);
      const umaskFile = path.join(root, "umask-file");
      const umaskDir = path.join(root, "umask-dir");
      const umaskRun = await runCommand({
        op: "run",
        command: node,
        args: [
          "--input-type=commonjs",
          "-e",
          `const fs=require('fs');fs.writeFileSync(${JSON.stringify(umaskFile)},'x',{mode:0o666});fs.mkdirSync(${JSON.stringify(umaskDir)},{mode:0o777})`,
        ],
        cwd: root,
        env: [["PATH", process.env["PATH"] ?? "/usr/bin:/bin"]],
        marker: `run-${process.pid}-umask`,
      });
      assert.equal(umaskRun.code, 0, umaskRun.stderr);
      assert.equal(statSync(umaskFile).mode & 0o060, 0o060);
      assert.equal(statSync(umaskFile).mode & 0o666, 0o664);
      assert.equal(statSync(umaskDir).mode & 0o777, 0o775);
      const procRead = invoke({ op: "probe", paths: [`/proc/${process.pid}/environ`] });
      assert.equal(procRead.code, 0, procRead.stderr);
      assert.deepEqual(parseProbeReport(procRead.stdout)?.readable, []);

      const privateDir = path.join(root, "private-dir");
      const hostFile = path.join(root, "host-file");
      writeFileSync(hostFile, "host-owned");
      chmodSync(hostFile, 0o600);
      const createPrivate = await runCommand({
        op: "run",
        command: node,
        args: [
          "--input-type=commonjs",
          "-e",
          `require('fs').mkdirSync(${JSON.stringify(privateDir)}, {mode: 0o700});require('fs').writeFileSync(${JSON.stringify(path.join(privateDir, "file"))},'x',{mode:0o600})`,
        ],
        cwd: root,
        env: [["PATH", process.env["PATH"] ?? "/usr/bin:/bin"]],
        marker: `run-${process.pid}-open`,
      });
      assert.equal(createPrivate.code, 0, createPrivate.stderr);
      const opened = invoke({ op: "open", directories: [root] });
      assert.equal(opened.code, 0, opened.stderr);
      assert.equal(readFileSync(path.join(privateDir, "file"), "utf8"), "x");
      assert.equal(statSync(hostFile).mode & 0o777, 0o600);
      const timed = await callRunAs({
        user: account ?? "",
        nodePath: node,
        launcherPath: launcher,
        timeoutMs: 100,
        frame: {
          op: "run",
          command: node,
          args: ["-e", "setInterval(()=>{},1000)"],
          cwd: root,
          env: [["PATH", "/usr/bin:/bin"]],
          marker: `run-${process.pid}-timeout`,
        },
      });
      assert.equal(timed.timedOut, true);
      assert.equal(timed.code, null);
      rmSync(privateDir, { recursive: true });

      const checkout = path.join(root, "checkout");
      mkdirSync(checkout);
      const git = (args: string[]) => {
        const result = spawnSync("git", args, { cwd: checkout, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
      };
      git(["init", "-q"]);
      git(["config", "user.name", "alice"]);
      git(["config", "user.email", "bot@example.com"]);
      writeFileSync(path.join(checkout, "tracked"), "x\n");
      const executable = path.join(checkout, "run-me");
      writeFileSync(executable, "#!/bin/sh\nprintf executable-ok\n");
      chmodSync(executable, 0o750);
      symlinkSync("tracked", path.join(checkout, "symlink"));
      const modules = path.join(checkout, "node_modules");
      mkdirSync(modules);
      writeFileSync(path.join(modules, "hard"), "module\n");
      linkSync(path.join(modules, "hard"), path.join(modules, "hard-two"));
      git(["add", "."]);
      git(["commit", "-m", "initial"]);
      await shareAgentTree(checkout);
      const hostRoot = path.join(root, "host");
      const gitObjects = path.join(hostRoot, "jobs", "one", "git", "objects", "ab");
      mkdirSync(gitObjects, { recursive: true });
      writeFileSync(path.join(gitObjects, "cd"), "object");
      await shareHostObjects(hostRoot, path.join(hostRoot, "jobs", "one", "git"));
      const secondObjects = path.join(hostRoot, "jobs", "two", "git", "objects");
      mkdirSync(secondObjects, { recursive: true });
      await shareHostObjects(hostRoot, path.join(hostRoot, "jobs", "two", "git"));
      const firstObjectRead = await runCommand({
        op: "run",
        command: "cat",
        args: [path.join(gitObjects, "cd")],
        cwd: checkout,
        env: [["PATH", process.env["PATH"] ?? "/usr/bin:/bin"]],
        marker: `run-${process.pid}-first-object-read`,
      });
      assert.equal(firstObjectRead.code, 0, firstObjectRead.stderr);
      assert.equal(firstObjectRead.stdout, "object");
      assert.equal(
        spawnSync("git", ["status", "--porcelain"], { cwd: checkout, encoding: "utf8" }).stdout,
        "",
      );
      assert.equal(
        spawnSync("git", ["diff", "--summary"], { cwd: checkout, encoding: "utf8" }).stdout,
        "",
      );
      const executableRun = await runCommand({
        op: "run",
        command: executable,
        args: [],
        cwd: checkout,
        env: [["PATH", process.env["PATH"] ?? "/usr/bin:/bin"]],
        marker: `run-${process.pid}-exec`,
      });
      assert.equal(executableRun.code, 0, executableRun.stderr);
      assert.equal(executableRun.stdout, "executable-ok");
      const packageRead = await runCommand({
        op: "run",
        command: "cat",
        args: [path.join(modules, "hard")],
        cwd: checkout,
        env: [["PATH", process.env["PATH"] ?? "/usr/bin:/bin"]],
        marker: `run-${process.pid}-package-read`,
      });
      assert.equal(packageRead.code, 0, packageRead.stderr);
      assert.equal(packageRead.stdout, "module\n");
      assert.equal(readFileSync(path.join(modules, "hard"), "utf8"), "module\n");
      const patch =
        "diff --git a/tracked b/tracked\n--- a/tracked\n+++ b/tracked\n@@ -1 +1 @@\n-x\n+y\n";
      assert.equal(
        spawnSync("git", ["apply"], { cwd: checkout, input: patch, encoding: "utf8" }).status,
        0,
      );
      assert.equal(readFileSync(path.join(modules, "hard"), "utf8"), "module\n");
      git(["status", "--short"]);
      const agentCommit = await runCommand({
        op: "run",
        command: "git",
        args: [
          "-c",
          `safe.directory=${checkout}`,
          "-c",
          "user.name=alice",
          "-c",
          "user.email=bot@example.com",
          "commit",
          "--allow-empty",
          "-m",
          "agent",
        ],
        cwd: checkout,
        env: [["PATH", process.env["PATH"] ?? "/usr/bin:/bin"]],
        marker: `run-${process.pid}-b`,
      });
      assert.equal(agentCommit.code, 0, agentCommit.stderr);
      assert.match(
        spawnSync("git", ["log", "-1", "--format=%s"], { cwd: checkout, encoding: "utf8" }).stdout,
        /agent/u,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
