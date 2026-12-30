import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { claimRoots } from "../../../src/cli/compose/cleanup.js";
import { workerDueWork } from "../../../src/cli/compose/dueWork.js";
import type { WorkerDueWorkInput } from "../../../src/cli/compose/dueWork.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { HailConfig } from "../../../src/config/types.js";
import { ASK_EVERY_MS } from "../../../src/core/tickSchedule.js";
import type { JobNeed } from "../../../src/core/types.js";
import { minimal } from "../../config/fixtures.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { age, exists, useTempRoot, writeFile } from "../../util/fsRemove.support.js";

const HOUR = 3_600_000;

describe("the disk of a worker's own host, against Postgres and real directories", () => {
  const temp = useTempRoot("due-work");
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE scheduled_task, job, resource, resource_host CASCADE");
  });

  /** A host whose roots are marked, and a way to leave something behind in them. */
  const withHost = async (
    fn: (config: HailConfig, leave: (name: string) => Promise<string>) => Promise<void>,
    cleanup: object = {},
  ): Promise<void> => {
    // The dot matters: the loader takes some long paths without one for an inline secret.
    const base = await temp.dir("roots.d");
    const workspace = { root: path.join(base, "work"), host_root: path.join(base, "host") };
    await fs.mkdir(workspace.root);
    await fs.mkdir(workspace.host_root);
    const config = parseConfig(
      minimal({ workspace: { ...workspace, min_free_disk: "1B" }, cleanup }),
    );
    try {
      await claimRoots(config, scratch.db, new MemoryLogger());
      await fn(config, async (name) => {
        const stray = path.join(workspace.root, "jobs", name);
        await writeFile(path.join(stray, "file"));
        await age(path.join(stray, "file"), 3 * HOUR);
        await age(stray, 3 * HOUR);
        return stray;
      });
    } finally {
      await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
    }
  };
  const worker = (config: HailConfig, over: Partial<WorkerDueWorkInput> = {}) => {
    const clock = new FakeClock(new Date());
    const log = new MemoryLogger();
    const end = workerDueWork({
      ...{ config, db: scratch.db, clock, log, mode: "loop", host: "host-a" },
      forges: { defaultForgeId: "main", get: () => new FakeCodeHost(), ids: () => [] },
      capabilities: new Set<JobNeed>(["workspace"]),
      ...over,
    });
    const passes = () => log.events.filter(({ name }) => name === "gc.done").length;
    return { clock, log, end, passes };
  };
  const until = async (done: () => boolean | Promise<boolean>): Promise<void> => {
    while (!(await done())) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const setBegun = (ago: string) =>
    scratch.db.query("UPDATE scheduled_task SET started_at = now() - $1::interval", [ago]);

  it("is cleaned at the start of a loop, due or not, and again when it is due", async () => {
    await withHost(async (config, leave) => {
      const first = await leave("left-1");
      const once = worker(config, { mode: "once" });
      await once.end(false);
      assert.equal(await exists(first), false, "it was due");

      const second = await leave("left-2");
      const { clock, end, passes } = worker(config);
      await until(() => passes() === 1 && clock.pendingTimers === 2);
      assert.equal(await exists(second), false, "it was not due, but the worker started");

      const third = await leave("left-3");
      clock.advance(ASK_EVERY_MS);
      await until(() => clock.pendingTimers === 2);
      assert.equal(await exists(third), true, "a minute later it is not due");
      await setBegun("16 minutes");
      clock.advance(ASK_EVERY_MS);
      await until(() => passes() === 2 && clock.pendingTimers === 2);
      assert.equal(await exists(third), false);
      await end(true);
      assert.equal(clock.pendingTimers, 0, "nothing is left that could start work");
    });
  });

  it("waits until it is due when cleanup.on_worker_start is off, and in run-once mode", async () => {
    await withHost(
      async (config, leave) => {
        await worker(config, { mode: "once" }).end(false);
        const left = await leave("left");
        const { clock, end, passes } = worker(config);
        await until(() => clock.pendingTimers === 2);
        await end(true);
        assert.deepEqual([passes(), await exists(left)], [0, true]);
        await worker(config, { mode: "once" }).end(false);
        assert.equal(await exists(left), true);

        // Another host has a schedule of its own.
        await worker(config, { mode: "once", host: "host-b" }).end(false);
        assert.equal(await exists(left), false);
      },
      { on_worker_start: false },
    );
  });

  it("leaves the checkout of a running job alone, whichever host runs it", async () => {
    await withHost(async (config, leave) => {
      const kept: string[] = [];
      for (const host of ["host-a", "host-b"]) {
        const { rows } = await scratch.db.query<{ id: string }>(
          `INSERT INTO job (kind, dedupe_key, thread_key, state)
           VALUES ('run.review', $1, $1, 'claimed') RETURNING id::text`,
          [host],
        );
        const locator = await fs.realpath(await leave(`running-on-${host}`));
        await scratch.db.query(
          `INSERT INTO resource (kind, locator, host, owner_kind, owner_id,
                                 created_at, expires_at, last_used_at, updated_at)
           VALUES ('workspace', $1, $2, 'job', $3, now() - interval '3 hours',
                   now() - interval '1 hour', now() - interval '3 hours', now())`,
          [locator, host, rows[0]?.id ?? ""],
        );
        kept.push(locator);
      }
      const left = await leave("left");
      await worker(config, { mode: "drain" }).end(false);
      assert.equal(await exists(left), false);
      for (const locator of kept) assert.equal(await exists(locator), true, locator);
    });
  });

  it("is no work of a worker without workspaces, or of one that was asked to stop", async () => {
    await withHost(async (config, leave) => {
      const left = await leave("left");
      await worker(config, { mode: "once", capabilities: new Set<JobNeed>() }).end(false);
      await worker(config, { mode: "once" }).end(true);
      assert.equal(await exists(left), true);
    });
  });
});
