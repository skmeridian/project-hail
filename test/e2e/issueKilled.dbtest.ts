import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { agents, item, open, run, writesOf } from "./support/issueWorld.js";
import type { World } from "./support/issueWorld.js";

/**
 * What Hail writes from a label to a merge, by number. Its worker is killed
 * when the code host has it and before the worker hears so. The writes of one
 * run are far apart, so that each kill meets another job.
 */
const RUNS: Readonly<Record<string, readonly number[]>> = {
  "the branch of the build, the review and the second review": [1, 5, 8],
  "the pull request, the fix and the merge": [2, 6, 9],
  "the label of the pull request and the comment on what was fixed": [3, 7],
  "the comment that it is open": [4],
};

/** One worker for one job, in this process. */
async function work(world: World): Promise<void> {
  const { code, text } = await world.hail("worker", "--mode", "once", "--capabilities", "agent");
  assert.equal(code, 0, text);
}

/** An hour later: every lease of the killed worker is over. */
async function hourLater({ db: { db } }: World): Promise<void> {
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
}

describe(
  "a worker that is killed between a write and the record of it",
  { timeout: 900_000 },
  () => {
    for (const [name, kills] of Object.entries(RUNS)) {
      it(`goes on once after ${name}`, async () => {
        const world = await open();
        const { host, github } = world;
        const last = kills.at(-1) ?? 0;
        let written = 0;
        let killed = 0;
        try {
          await run(world, async () => {
            if (written >= last) {
              await work(world);
              return;
            }
            const before = killed;
            const worker = world.start("worker", "--mode", "once", "--capabilities", "agent");
            host.onWritten = () => {
              written += 1;
              if (kills.includes(written) && worker.kill("SIGKILL")) killed += 1;
            };
            await once(worker, "close");
            if (killed > before) await hourLater(world);
          });
          assert.equal(killed, kills.length, "a kill is missing");
          assert.deepEqual(github.unknown, []);
          assert.deepEqual(await item(world), [{ state: "done", pull_number: 13 }]);
          assert.equal(host.issueClosed, true);
          assert.deepEqual(host.pull?.labels, ["bot"]);
          const writes = writesOf(world);
          const count = (end: string) => writes.filter((write) => write.endsWith(end)).length;
          assert.deepEqual(
            {
              pushes: count("POST /octo-org/widgets.git/git-receive-pack"),
              pulls: count("/pulls"),
              labels: count("/labels"),
              merges: count("/merge"),
              onIssue: host.issue.comments.length,
              onPull: host.pull?.comments.length,
            },
            { pushes: 2, pulls: 1, labels: 1, merges: 1, onIssue: 1, onPull: 3 },
            writes.join("\n"),
          );
          // No agent is paid twice for what was already done.
          assert.deepEqual(await agents(world.record), ["plan", "build", "judge", "fix", "judge"]);
        } finally {
          await world.close();
        }
      });
    }
  },
);

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** What jobs and runs left on the disk. */
async function left({ root: { dir } }: World): Promise<string[]> {
  const lists = ["work/jobs", "host/jobs", "host/runs"].map(async (name) =>
    (await readdir(path.join(dir, name)).catch(() => []))
      .filter((entry) => !entry.endsWith(".hail-root"))
      .map((entry) => `${name}/${entry}`),
  );
  return (await Promise.all(lists)).flat();
}

describe("a worker that is killed while an agent runs", { timeout: 900_000 }, () => {
  it("ends the agent, starts it once more and leaves nothing behind", async () => {
    const modes = ["plan", "build", "judge", "fix"];
    const world = await open({ wait: true });
    const { host, github } = world;
    const orphans = new Map<string, number>();
    try {
      await run(world, async () => {
        if (orphans.size === modes.length) {
          await work(world);
          return;
        }
        const worker = world.start("worker", "--mode", "once", "--capabilities", "agent");
        const closed = once(worker, "close");
        let orphan: { mode: string; pid: number } | undefined;
        while (worker.exitCode === null && orphan === undefined) {
          await sleep(50);
          orphan = (await readFile(world.record, "utf8"))
            .split("\n")
            .slice(0, -1)
            .map((line) => JSON.parse(line) as { mode: string; pid: number })
            .find(({ mode }) => !orphans.has(mode));
        }
        if (orphan === undefined) {
          await closed;
          return;
        }
        const { mode, pid } = orphan;
        orphans.set(mode, pid);
        worker.kill("SIGKILL");
        await closed;
        assert.ok(alive(pid), "the agent outlives its worker");
        assert.notDeepEqual(await left(world), []);
        await hourLater(world);
        const cleaned = await world.hail("gc");
        assert.equal(cleaned.code, 0, cleaned.text);
        for (let tries = 0; alive(pid) && tries < 100; tries += 1) await sleep(50);
        assert.equal(alive(pid), false, cleaned.text);
        // From now on this agent answers at once.
        await writeFile(path.join(world.root.dir, `go-${mode}`), "");
      });
      assert.deepEqual([...orphans.keys()], modes);
      assert.deepEqual(github.unknown, []);
      assert.deepEqual(await item(world), [{ state: "done", pull_number: 13 }]);
      const twice = modes.flatMap((mode) => [mode, mode]);
      assert.deepEqual(await agents(world.record), [...twice, "judge"]);
      const count = (end: string) => writesOf(world).filter((write) => write.endsWith(end)).length;
      assert.deepEqual(
        [count("/git-receive-pack"), count("/pulls"), count("/labels"), count("/merge")],
        [2, 1, 1, 1],
      );
      assert.equal(host.pull?.comments.length, 3);
      assert.deepEqual(await left(world), []);
    } finally {
      for (const pid of orphans.values()) if (alive(pid)) process.kill(pid, "SIGKILL");
      await world.close();
    }
  });
});
