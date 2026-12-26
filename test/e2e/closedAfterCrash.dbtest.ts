import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, it } from "node:test";

import { Loop } from "./support/loop.js";

/** The directories a worker makes things in for one job or one run. */
const DIRS = ["work/jobs", "work/threads", "host/jobs", "host/threads", "host/runs"];

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a pull request that is closed after its worker was killed", () => {
  let loop: Loop | undefined;
  let agent: number | undefined;
  afterEach(async () => {
    if (agent !== undefined && alive(agent)) process.kill(agent, "SIGKILL");
    await loop?.close();
  });

  it("leaves no file, no process, no open row and no failed job on the host", async () => {
    const running = await Loop.start("shadow");
    loop = running;
    const { dir } = running.root;
    const { db } = running.db;
    const left = async (): Promise<string[]> => {
      const lists = DIRS.map(async (name) =>
        (await readdir(path.join(dir, name))).map((entry) => `${name}/${entry}`),
      );
      return (await Promise.all(lists)).flat().filter((entry) => !entry.endsWith(".hail-root"));
    };
    const unreleased = async (): Promise<unknown[]> =>
      (await db.query("SELECT kind FROM resource WHERE state <> 'released' ORDER BY kind")).rows;

    const adapter = path.join(dir, "judge.json");
    const judge = await readFile(adapter, "utf8");
    await writeFile(adapter, judge.replace('"judge"', '"hang"'));
    await running.poll();
    const worker = running.start("worker", "--mode", "loop", "--capabilities", "agent");
    for (let tries = 0; agent === undefined && tries < 600; tries += 1) {
      await sleep(100);
      const [seen] = (await readFile(running.record, "utf8")).split("\n");
      if (seen !== undefined && seen !== "") agent = (JSON.parse(seen) as { pid: number }).pid;
    }
    assert.ok(agent !== undefined, "the agent did not start");
    worker.child.kill("SIGKILL");
    const { text: killed } = await worker.ended;
    assert.ok(alive(agent), "the agent outlives its worker");
    const rest = await left();
    for (const name of ["work/jobs", "host/jobs", "host/runs"]) {
      assert.ok(
        rest.some((entry) => entry.startsWith(name)),
        `nothing left in ${name}: the test proves nothing\n${killed}`,
      );
    }

    // An hour later: the lease is over, and the host is due for its cleaning pass.
    await db.query(
      `UPDATE job SET claimed_at = claimed_at - interval '1 hour',
                      heartbeat_at = heartbeat_at - interval '1 hour' WHERE state = 'claimed'`,
    );
    await db.query(
      `UPDATE agent_run SET started_at = started_at - interval '1 hour',
                            heartbeat_at = heartbeat_at - interval '1 hour'`,
    );
    await db.query("UPDATE resource SET created_at = created_at - interval '1 hour'");
    await db.query("UPDATE scheduled_task SET started_at = started_at - interval '1 hour'");
    running.host.closed = true;
    await running.poll();
    const drain = await running.hail("worker", "--mode", "drain", "--capabilities", "agent");

    const why = await running.trace(drain.text);
    assert.equal(drain.code, 0, why);
    assert.deepEqual(await left(), [], why);
    // The object cache belongs to the repository and has an expiry of its own. The log of the run
    // is kept on purpose, because it explains the end; `cleanup.transcripts` limits it.
    assert.deepEqual(await unreleased(), [{ kind: "cache" }, { kind: "transcript" }], why);
    assert.ok(!alive(agent), "the agent of the killed worker still runs");
    // The hourly look for lost work is the repository's, and not left by the pull request.
    const open = await db.query(
      "SELECT kind, state FROM job WHERE state NOT IN ('done') AND kind <> 'reconcile.repo'",
    );
    assert.deepEqual(open.rows, [], why);
    assert.doesNotMatch(drain.text, /"level":"error"/u);
    assert.deepEqual(running.writes(), []);
  });
});
