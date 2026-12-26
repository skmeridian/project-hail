import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, it } from "node:test";

import { Loop } from "./support/loop.js";

const AGENT_WORKER = ["worker", "--capabilities", "agent", "--mode"];

async function until(what: string, done: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; !(await done()); tries += 1) {
    assert.ok(tries < 2400, `not within 4 minutes: ${what}`);
    await sleep(100);
  }
}

/** Two real `hail worker` processes of one installation (one `instance_id`). */
describe("two workers of one installation", () => {
  let loop: Loop | undefined;
  afterEach(() => loop?.close());

  /** An installation whose reviewer answers only once `finish` was called, and then passes. */
  async function installation() {
    const running = await Loop.start("shadow", 2);
    loop = running;
    const go = path.join(running.root.dir, "go");
    const adapter = path.join(running.root.dir, "judge.json");
    const judge = JSON.parse(await readFile(adapter, "utf8")) as { args: string[][] };
    judge.args[0]?.push(go);
    await writeFile(adapter, JSON.stringify(judge));
    const { db } = running.db;
    const count = async (sql: string): Promise<number> =>
      Number((await db.query(`SELECT count(*)::int AS n FROM ${sql}`)).rows[0]?.["n"]);
    return {
      running,
      finish: () => writeFile(go, ""),
      inReview: () => until("the agent starts", async () => (await running.agents()).length > 0),
      shares: () => count("repo_ownership, jsonb_each(holders)"),
      leases: () => count("repo_ownership WHERE expires_at > clock_timestamp()"),
      busy: () =>
        count("job WHERE state = 'claimed' OR state = 'queued' AND available_at <= now()"),
    };
  }

  it("keeps the review of one when the other, with nothing to do, ends in the middle of it", async () => {
    const { running, finish, inReview, shares, leases } = await installation();
    await running.poll();
    const reviewer = running.start(...AGENT_WORKER, "drain");
    await inReview();
    const idle = await running.hail(...AGENT_WORKER, "drain");
    assert.equal(idle.code, 0, idle.text);
    assert.equal(await shares(), 1, "it gave up its own share only");
    await finish();
    const { code, text } = await reviewer.ended;
    const why = await running.trace(text);
    assert.equal(code, 0, why);
    assert.deepEqual(await running.agents(), ["judge"], why);
    assert.doesNotMatch(text, /job\.handed-back|ownership lost/u);
    assert.equal(await leases(), 0, "the last one out ends the lease");
  });

  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    it(`keeps the review of the second when the first, which took the lease, gets ${signal}`, async () => {
      const { running, finish, inReview, shares, leases, busy } = await installation();
      const first = running.start("worker", "--capabilities", "short", "--mode", "loop");
      await until("the first worker has the lease", async () => (await shares()) === 1);
      const second = running.start(...AGENT_WORKER, "loop");
      await until("the second one has a share", async () => (await shares()) === 2);
      await running.poll();
      await inReview();
      first.child.kill(signal);
      const { text: end } = await first.ended;
      const killed = signal === "SIGKILL";
      assert.equal(await shares(), killed ? 2 : 1, end);
      await finish();
      await until("nothing is left to do", async () => (await busy()) === 0);
      second.child.kill("SIGTERM");
      const { code, text } = await second.ended;
      const why = await running.trace(text);
      assert.equal(code, 0, why);
      assert.deepEqual(await running.agents(), ["judge"], why);
      assert.doesNotMatch(text, /job\.handed-back|ownership lost/u);
      // Nobody can know that a killed one is dead: its share runs out by itself.
      assert.equal(await leases(), killed ? 1 : 0, why);
      if (!killed) return;
      const { rows } = await running.db.db.query(
        `SELECT expires_at < clock_timestamp() + interval '5 minutes' AS soon,
                expires_at = (SELECT max((value ->> 'until')::timestamptz)
                                FROM jsonb_each(holders)) AS its
           FROM repo_ownership`,
      );
      assert.deepEqual(rows, [{ soon: true, its: true }]);
    });
  }
});
