import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, it } from "node:test";

import { Loop } from "./support/loop.js";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a worker whose log nobody can read any more", () => {
  let loop: Loop | undefined;
  let agent: number | undefined;
  let worker: ChildProcess | undefined;
  afterEach(async () => {
    worker?.kill("SIGKILL");
    if (agent !== undefined && alive(agent)) process.kill(agent, "SIGKILL");
    await loop?.close();
  });

  it("claims nothing when the output is broken from the start", async () => {
    const running = await Loop.start("shadow");
    loop = running;
    await running.poll();
    const { child, ended } = running.start("worker", "--mode", "loop", "--capabilities", "agent");
    worker = child;
    child.stdout?.destroy();
    const { code, text } = await ended;

    assert.equal(code, 1, text);
    const { rows } = await running.db.db.query("SELECT state, claimed_at FROM job");
    assert.ok(rows.length > 0);
    for (const row of rows) assert.deepEqual(row, { state: "queued", claimed_at: null });
    assert.equal(await readFile(running.record, "utf8"), "", "no agent ran");
  });

  it("ends its agent and gives the job back, and the attempt does not count", async () => {
    const running = await Loop.start("shadow");
    loop = running;
    const { db } = running.db;
    const adapter = path.join(running.root.dir, "judge.json");
    const judge = await readFile(adapter, "utf8");
    await writeFile(adapter, judge.replace('"judge"', '"hang"'));
    await running.poll();
    const { child, ended } = running.start("worker", "--mode", "loop", "--capabilities", "agent");
    worker = child;
    for (let tries = 0; agent === undefined && tries < 600; tries += 1) {
      await sleep(100);
      const [seen] = (await readFile(running.record, "utf8")).split("\n");
      if (seen !== undefined && seen !== "") agent = (JSON.parse(seen) as { pid: number }).pid;
    }
    assert.ok(agent !== undefined, "the agent did not start");

    // Both ends close, as when `hail worker 2>&1 | tee log` loses its reader.
    // The worker learns of it when it writes its next line.
    child.stdout?.destroy();
    child.stderr?.destroy();
    const { code, text } = await ended;

    assert.equal(code, 1, text);
    assert.ok(!alive(agent), "the agent outlived its worker");
    const { rows } = await db.query("SELECT state, attempts FROM job WHERE state <> 'done'");
    assert.deepEqual(rows, [{ state: "queued", attempts: 0 }]);
    const steps = await db.query("SELECT step FROM step_budget");
    assert.deepEqual(steps.rows, []);
    const stops = await db.query("SELECT step, used FROM retry_budget WHERE used > 0");
    assert.deepEqual(stops.rows, [{ step: "run.internal-review#interrupted", used: 1 }]);
    const processes = await db.query("SELECT state FROM resource WHERE kind = 'process'");
    assert.deepEqual(processes.rows, [{ state: "released" }]);
    assert.deepEqual(running.writes(), []);
  });
});
