import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";

import { commandEnv } from "../../../src/cli/compose/hostCommands.js";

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
