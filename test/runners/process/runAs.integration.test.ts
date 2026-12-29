import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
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
import { after, describe, it } from "node:test";

import { commandEnv } from "../../../src/cli/compose/hostCommands.js";
import { readReport, reportPathIn } from "../../../src/cli/compose/reportFile.js";
import { encodeFrame, parseProbeReport } from "../../../src/runners/process/runAs.js";
import { callRunAs } from "../../../src/runners/process/runAsCall.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import { RUN_MARKER_ENV } from "../../../src/runners/process/marker.js";
import { shareAgentTree, shareHostObjects } from "../../../src/workspace/agentTree.js";
import { secureWorkFolders } from "../../../src/workspace/workFolders.js";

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
      nonce: randomUUID(),
    }),
  );
  return child;
}

async function waitForMarker(marker: string, present: boolean): Promise<number | undefined> {
  let last = "";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = invoke({ op: "find", marker });
    last = `${String(result.code)} ${result.stderr}`;
    const first = result.stdout.trim().split("\n")[0];
    if (result.stdout.trim().length > 0 === present) {
      const pid = first?.split(":")[0];
      return pid !== undefined && /^\d+$/u.test(pid) ? Number(pid) : undefined;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`marker ${present ? "did not appear" : "did not disappear"}: ${last}`);
}

function isRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    return !stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .startsWith("Z ");
  } catch {
    return false;
  }
}

describe("run_as Linux integration", { skip: !available }, () => {
  // The clean-up opens a run's folder and ends what works in it, so a run never gets /tmp itself.
  const work = available ? mkdtempSync(path.join(tmpdir(), "hail-run-as-cwd-")) : "";
  if (available) chmodSync(work, 0o2777);
  after(() => {
    if (work !== "") rmSync(work, { recursive: true, force: true });
  });

  it("consumes the start nonce and does not mistake program stderr for launcher output", async () => {
    const host = createNodeProcessHost();
    const marker = `run-${process.pid}-nonce`;
    const child = host.spawn({
      command: node,
      args: [
        "-e",
        "process.stderr.write('hail launcher: could not start fake: text\\n');process.exit(0)",
      ],
      cwd: work,
      env: { PATH: "/usr/bin:/bin", [RUN_MARKER_ENV]: marker },
      runAs: { user: account ?? "", node, launcher },
    });
    const stderr: string[] = [];
    child.onStderrLine((line) => stderr.push(line));
    const exit = await child.exited;
    assert.equal(exit.launchError, undefined);
    assert.equal(exit.exitCode, 0);
    assert.deepEqual(stderr, ["hail launcher: could not start fake: text"]);
    await host.killAll();
  });

  it("keeps the leader exit status when SIGKILL cleanup cannot reap", async () => {
    const host = createNodeProcessHost({
      runAsCall: async (input) => {
        if (input.frame.op === "reap") {
          return { code: 1, stdout: "", stderr: "reap failed", timedOut: false };
        }
        if (input.frame.op === "find") {
          return { code: 0, stdout: "12345", stderr: "", timedOut: false };
        }
        return callRunAs(input);
      },
    });
    const child = host.spawn({
      command: node,
      args: ["-e", "process.stdout.write('ready\\n');setInterval(()=>{},1000)"],
      cwd: work,
      env: { PATH: "/usr/bin:/bin", [RUN_MARKER_ENV]: `run-${process.pid}-reap-failure` },
      runAs: { user: account ?? "", node, launcher },
    });
    const ready = new Promise<void>((resolve) =>
      child.onStdoutLine((line) => {
        if (line === "ready") resolve();
      }),
    );
    await ready;
    await child.kill();
    const exit = await child.exited;
    assert.equal(exit.exitCode, 137, JSON.stringify(exit));
    assert.equal(exit.killFailed, true);
    assert.equal(exit.launchError, undefined);
    await host.killAll();
  });

  it("keeps markers independent and reaps on pipe close or worker death", async () => {
    const firstMarker = `run-${process.pid}-first`;
    const secondMarker = `run-${process.pid}-second`;
    const first = startLongRun(firstMarker);
    const second = startLongRun(secondMarker);
    let third: ChildProcessWithoutNullStreams | undefined;
    const pids: number[] = [];
    try {
      const firstPid = await waitForMarker(firstMarker, true);
      const secondPid = await waitForMarker(secondMarker, true);
      if (firstPid !== undefined) pids.push(firstPid);
      if (secondPid !== undefined) pids.push(secondPid);
      assert.equal(invoke({ op: "reap", marker: firstMarker }).code, 0);
      await waitForMarker(firstMarker, false);
      assert.ok(firstPid === undefined || !isRunning(firstPid));
      await waitForMarker(secondMarker, true);
      second.stdin.end();
      await new Promise<void>((resolve) => second.once("exit", () => resolve()));
      await waitForMarker(secondMarker, false);
      assert.ok(secondPid === undefined || !isRunning(secondPid));

      const thirdMarker = `run-${process.pid}-worker-kill`;
      third = startLongRun(thirdMarker);
      const thirdPid = await waitForMarker(thirdMarker, true);
      if (thirdPid !== undefined) pids.push(thirdPid);
      third.kill("SIGKILL");
      await waitForMarker(thirdMarker, false);
      assert.ok(thirdPid === undefined || !isRunning(thirdPid));
    } finally {
      for (const marker of [firstMarker, secondMarker, `run-${process.pid}-worker-kill`])
        invoke({ op: "reap", marker });
      for (const pid of pids) {
        if (existsSync(`/proc/${String(pid)}`))
          spawnSync("sudo", ["-n", "-u", account ?? "", "--", "kill", "-KILL", String(pid)]);
      }
      first.stdin.destroy();
      second.stdin.destroy();
      third?.stdin.destroy();
      first.kill("SIGKILL");
      second.kill("SIGKILL");
      third?.kill("SIGKILL");
    }
  });

  it("does not let the agent replace a folder above the checkouts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "hail-run-as-root-"));
    const look = (): string | undefined => {
      const { code, stdout, stderr } = invoke({ op: "probe", paths: [], writeDir: root });
      assert.equal(code, 0, stderr);
      return parseProbeReport(stdout)?.workRoot;
    };
    try {
      chmodSync(root, 0o2770);
      assert.equal(look(), "writable");
      chmodSync(root, 0o700);
      assert.equal(look(), "closed");
      chmodSync(root, 0o750);
      assert.equal(look(), "wrong-group");
      chmodSync(root, 0o2750);
      assert.equal(look(), "ready");
      const link = `${root}-link`;
      symlinkSync(root, link);
      try {
        chmodSync(root, 0o2770);
        const linked = invoke({ op: "probe", paths: [], writeDir: link });
        assert.equal(parseProbeReport(linked.stdout)?.workRoot, "closed");
      } finally {
        rmSync(link);
        chmodSync(root, 0o2750);
      }
      const folders = { jobs: path.join(root, "jobs"), threads: path.join(root, "threads") };
      const before = process.umask(0o002);
      try {
        await secureWorkFolders(folders);
      } finally {
        process.umask(before);
      }
      const shared = path.join(folders.jobs, "one", "repo");
      mkdirSync(shared, { recursive: true });
      await shareAgentTree(shared);
      const attempt = `const fs=require("fs"),p=require("path");const out=[];
        const t=(n,f)=>{try{f();out.push(n)}catch(e){out.push(n+":"+e.code)}};
        for(const n of ["jobs","threads"])t(n,()=>fs.renameSync(p.join(process.argv[1],n),p.join(process.argv[1],n+"-gone")));
        t("into-threads",()=>fs.mkdirSync(p.join(process.argv[1],"threads","mine")));
        t("own",()=>fs.writeFileSync(p.join(process.argv[1],"jobs","one","repo","note"),"x"));
        process.stdout.write(out.join(" "));`;
      const run = await runCommand({
        ...{ op: "run", command: node, args: ["--input-type=commonjs", "-e", attempt, root] },
        ...{ cwd: shared, env: [["PATH", process.env["PATH"] ?? "/usr/bin:/bin"]] },
        ...{ marker: `run-${process.pid}-swap`, nonce: randomUUID() },
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.stdout, "jobs:EACCES threads:EACCES into-threads:EACCES own");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lets a command write its test report, and the host reads it", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "hail-run-as-report-"));
    try {
      chmodSync(root, 0o2750);
      const [scratchDir, hostDir] = [path.join(root, "scratch"), path.join(root, "host")];
      for (const dir of [scratchDir, hostDir]) mkdirSync(dir, { mode: 0o750 });
      const env = await commandEnv(
        {
          ...{ hostEnv: process.env, platform: "linux", runAs: { user: account ?? "" } },
          identity: { name: "Hail", email: "bot@example.com" },
        },
        { scratchDir, hostDir },
      );
      const report = reportPathIn(scratchDir);
      const xml = '<testsuite><testcase name="adds" classname="sum.test.ts"/></testsuite>';
      const write = `require("fs").writeFileSync(process.argv[1], process.argv[2])`;
      const run = await runCommand({
        ...{ op: "run", command: node, cwd: root, env: Object.entries(env) },
        args: ["--input-type=commonjs", "-e", write, report, xml],
        ...{ marker: `run-${process.pid}-report`, nonce: randomUUID() },
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal((await readReport("junit", report))?.tests[0]?.outcome, "passed");
    } finally {
      rmSync(root, { recursive: true, force: true });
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
        nonce: randomUUID(),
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
        nonce: randomUUID(),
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
        nonce: randomUUID(),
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
          nonce: randomUUID(),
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
        nonce: randomUUID(),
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
        nonce: randomUUID(),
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
        nonce: randomUUID(),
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
        nonce: randomUUID(),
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
