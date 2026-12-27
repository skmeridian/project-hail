import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";

import { commandEnv, runHostCommand } from "../../../src/cli/compose/hostCommands.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import { CHILD_SCRIPT, assertAllGone } from "../../runners/process/support.js";

it("gives the commands that check a fix no agent's sign-in, by name or by value", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hail-command-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostEnv = {
    PATH: process.env["PATH"],
    CLAUDE_CODE_OAUTH_TOKEN: "invented-sign-in",
    CLAUDE_CONFIG_DIR: path.join(root, "invented-config"),
    WIDGET_API_KEY: "invented-key",
  };
  const identity = { name: "hail-bot", email: ["hail-bot", "noreply.hail.invalid"].join("@") };
  const env = await commandEnv(
    { hostEnv, identity, platform: process.platform },
    { scratchDir: path.join(root, "scratch"), hostDir: path.join(root, "host") },
  );
  for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "WIDGET_API_KEY"]) {
    assert.equal(env[name], undefined, name);
  }
  assert.ok(!JSON.stringify(env).includes("invented-"));
});

it("ends what a command leaves running in the scratch folder of its run", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hail-command-left-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [cwd, scratch] = [path.join(root, "job", "repo"), path.join(root, "job", "scratch")];
  for (const dir of [cwd, scratch]) await mkdir(dir, { recursive: true });
  const processHost = createNodeProcessHost({ trackIntervalMs: 0, sweepCwdUnder: [root] });
  const deps = {
    ...{ processHost, tracker: new MemoryResourceTracker(), log: new MemoryLogger() },
    ...{ hostname: "worker-a", hostEnv: process.env, platform: process.platform },
    identity: { name: "hail-bot", email: ["hail-bot", "noreply.hail.invalid"].join("@") },
  };
  // Windows starts nothing in an empty environment, so the command gets the one it has in use.
  const env = await commandEnv(deps, { scratchDir: scratch, hostDir: path.join(root, "host") });
  let left = 0;
  const end = await runHostCommand(
    deps,
    {
      name: "tests",
      run: [process.execPath, CHILD_SCRIPT, "orphan", "detached", scratch],
      timeoutMs: 60_000,
    },
    {
      ...{ cwd, ownDirs: [scratch], env, jobId: "job-1", event: "check.command" },
      ...{ signal: new AbortController().signal, onLeft: () => undefined },
      onLine: (line) => {
        left = Number(/^grandchild:(\d+)$/u.exec(line)?.[1] ?? left);
      },
    },
  );
  assert.equal(end, "passed");
  assert.ok(left > 0);
  await assertAllGone((pid) => processHost.isAlive(pid), [left]);
});
