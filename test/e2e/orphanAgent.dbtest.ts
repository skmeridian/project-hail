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

describe("an agent whose worker was killed", () => {
  let loop: Loop | undefined;
  let agent: number | undefined;
  const workers: ChildProcess[] = [];
  afterEach(async () => {
    for (const child of workers) child.kill("SIGKILL");
    if (agent !== undefined && alive(agent)) process.kill(agent, "SIGKILL");
    await loop?.close();
  });

  it("is ended as soon as a worker starts on the host, long before the lease is over", async () => {
    const running = await Loop.start("shadow");
    loop = running;
    const { db } = running.db;
    const adapter = path.join(running.root.dir, "judge.json");
    const judge = await readFile(adapter, "utf8");
    await writeFile(adapter, judge.replace('"judge"', '"hang"'));
    const start = () => {
      const worker = running.start("worker", "--mode", "loop", "--capabilities", "agent");
      workers.push(worker.child);
      return worker;
    };

    await running.poll();
    const first = start();
    for (let tries = 0; agent === undefined && tries < 600; tries += 1) {
      await sleep(100);
      const [seen] = (await readFile(running.record, "utf8")).split("\n");
      if (seen !== undefined && seen !== "") agent = (JSON.parse(seen) as { pid: number }).pid;
    }
    assert.ok(agent !== undefined, "the agent did not start");

    // The agent says its pid as soon as it runs; the worker adds it to the row a moment later.
    const starters = async (): Promise<unknown[]> =>
      (
        await db.query(
          "SELECT meta #>> '{starter,pid}' AS by FROM resource WHERE kind = 'process' AND locator = $1",
          [String(agent)],
        )
      ).rows;
    for (let tries = 0; (await starters()).length === 0 && tries < 100; tries += 1)
      await sleep(100);
    const named = await starters();
    assert.ok(named.length > 0, "no row with the agent's process id within 10 s of its start");
    assert.deepEqual(named, [{ by: String(first.child.pid) }], "the row names the worker");

    // A second worker on the same host leaves the agent of a running one alone.
    // The cleaning begins when the look for left-over agents has ended.
    await db.query("DELETE FROM scheduled_task WHERE task = 'host.clean'");
    const beside = start();
    const looked = async (): Promise<boolean> =>
      (await db.query("SELECT 1 FROM scheduled_task WHERE task = 'host.clean'")).rows.length > 0;
    for (let tries = 0; !(await looked()) && tries < 600; tries += 1) await sleep(100);
    assert.ok(await looked(), "the second worker did not look");
    assert.ok(alive(agent), "the agent of a running worker was ended");

    for (const { child } of [first, beside]) child.kill("SIGKILL");
    await Promise.all([first.ended, beside.ended]);
    assert.ok(alive(agent), "the agent outlives its worker");

    const next = start();
    let said = "";
    next.child.stdout?.on("data", (chunk: Buffer) => (said += chunk.toString()));
    next.child.stderr?.on("data", (chunk: Buffer) => (said += chunk.toString()));
    // The worker says so only after the process has ended and its row is released.
    const reported = (): boolean => said.includes('"event":"process.orphan"');
    for (let tries = 0; !reported() && tries < 600; tries += 1) await sleep(100);
    const ended = !alive(agent);
    next.child.kill("SIGKILL");
    const { text } = await next.ended;
    assert.ok(ended, await running.trace(text));
    assert.match(text, /"event":"process\.orphan"[^\n]*"reason":"worker-gone"/u);
    const { rows } = await db.query("SELECT state, failure FROM agent_run ORDER BY started_at");
    assert.deepEqual(rows[0], { state: "lost", failure: "host-gone" });
    assert.deepEqual(running.writes(), []);
  });
});
