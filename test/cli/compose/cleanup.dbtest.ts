import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { claimRoots, diskGateOf } from "../../../src/cli/compose/cleanup.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { HailConfig } from "../../../src/config/types.js";
import { CHECKOUT_KINDS } from "../../../src/core/diskGate.js";
import { readInstallationId } from "../../../src/core/installation.js";
import { readMigrations } from "../../../src/core/migrate.js";
import { minimal } from "../../config/fixtures.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { linkDir, useTempRoot, writeFile } from "../../util/fsRemove.support.js";

const MARKER = ".hail-root";
const DIRS = [
  "host/cache",
  "host/jobs",
  "host/runs",
  "host/threads",
  "host/transcripts",
  "work/deps",
  "work/jobs",
  "work/threads",
];

describe("claimRoots against Postgres and real directories", () => {
  const temp = useTempRoot("claim-roots");
  let one: TestDb;
  let other: TestDb;
  before(async () => {
    [one, other] = [await openTestDb(), await openTestDb()];
  });
  after(async () => {
    await one.close();
    await other.close();
  });

  const withRoots = async (fn: (base: string, config: HailConfig) => Promise<void>) => {
    // The dot matters: the loader takes some long paths without one for an inline secret.
    const base = await temp.dir("roots.d");
    const workspace = { root: path.join(base, "work"), host_root: path.join(base, "host") };
    await fs.mkdir(workspace.root);
    await fs.mkdir(workspace.host_root);
    try {
      await fn(base, parseConfig(minimal({ workspace })));
    } finally {
      await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
    }
  };
  const marked = async (base: string): Promise<string[]> =>
    (await fs.readdir(base, { recursive: true }))
      .filter((name) => path.basename(name) === MARKER)
      .map((name) => path.dirname(name).replaceAll(path.sep, "/"))
      .sort();

  it("marks every directory with the installation's id, and again changes nothing", async () => {
    await withRoots(async (base, config) => {
      const log = new MemoryLogger();
      await claimRoots(config, one.db, log);
      await claimRoots(config, one.db, log);
      assert.deepEqual(await marked(base), DIRS);
      const text = await fs.readFile(path.join(base, "work", "jobs", MARKER), "utf8");
      assert.ok(text.includes(`installation: ${await readInstallationId(one.db)}\n`));
      assert.deepEqual(log.events, []);
    });
  });

  it("refuses the directories of another installation and writes nothing", async () => {
    await withRoots(async (base, config) => {
      await claimRoots(config, one.db, new MemoryLogger());
      // Only the last one it looks at still says whose it is.
      for (const dir of DIRS.filter((dir) => dir !== "work/deps")) {
        await fs.rm(path.join(base, dir, MARKER));
      }
      await assert.rejects(claimRoots(config, other.db, new MemoryLogger()), (error) => {
        assert.ok(error instanceof ComposeError);
        assert.match(error.message, /belongs to another Hail installation/u);
        // The other installation may be the operator's own old one: say what to do then.
        assert.match(error.message, /database is new .* stop the workers, empty both/u);
        return true;
      });
      assert.deepEqual(await marked(base), ["work/deps"]);
    });
  });

  it("takes its directories back when a lost id is restored from a marker", async () => {
    const lost = await openTestDb();
    try {
      await withRoots(async (base, config) => {
        await claimRoots(config, lost.db, new MemoryLogger());
        await lost.db.query("DROP TABLE installation");
        const file = (await readMigrations()).find(({ name }) => name.startsWith("180_"));
        assert.ok(file);
        await lost.db.query(file.sql);
        await assert.rejects(claimRoots(config, lost.db, new MemoryLogger()), ComposeError);

        const marker = await fs.readFile(path.join(base, "work", "jobs", MARKER), "utf8");
        const id = /^installation: (\S+)$/mu.exec(marker)?.[1];
        await lost.db.query("UPDATE installation SET id = $1", [id ?? ""]);
        const log = new MemoryLogger();
        await claimRoots(config, lost.db, log);
        assert.deepEqual(log.events, []);
      });
    } finally {
      await lost.close();
    }
  });

  it("uses a directory that already holds things, without a marker, and logs it", async () => {
    await withRoots(async (base, config) => {
      await writeFile(path.join(base, "work", "jobs", "from-before", "file"));
      const log = new MemoryLogger();
      await claimRoots(config, one.db, log);
      assert.deepEqual(
        await marked(base),
        DIRS.filter((dir) => dir !== "work/jobs"),
      );
      assert.deepEqual(
        log.events.map((event) => event.name),
        ["cleanup.root-unmanaged"],
      );
    });
  });

  it("refuses a directory that is a link", async () => {
    await withRoots(async (base, config) => {
      await fs.mkdir(path.join(base, "elsewhere"));
      await linkDir(path.join(base, "elsewhere"), path.join(base, "host", "cache"));
      await assert.rejects(claimRoots(config, one.db, new MemoryLogger()), /is a link/u);
      assert.deepEqual(await marked(base), []);
    });
  });
});

describe("diskGateOf against Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });

  it("holds back checkouts when either root's disk is full or cannot be read, and logs it once", async () => {
    const workspace = { root: "/srv/work", host_root: "/srv/host", min_free_disk: "1GB" };
    const config = parseConfig(minimal({ workspace }));
    const roomy = 50 * 1024 ** 3;
    const cases: { free: Record<string, number | null>; reason: string }[] = [
      { free: { "/srv/work": 1, "/srv/host": null }, reason: "disk-unreadable" },
      { free: { "/srv/work": null, "/srv/host": roomy }, reason: "disk-unreadable" },
      { free: { "/srv/work": roomy, "/srv/host": null }, reason: "disk-unreadable" },
      { free: { "/srv/work": roomy, "/srv/host": 1 }, reason: "min-free-disk" },
    ];
    for (const [index, { free, reason }] of cases.entries()) {
      const log = new MemoryLogger();
      const ask = () => {
        // A new gate each time, as in several workers on one host.
        const gate = diskGateOf({
          ...{ config, db: scratch.db, log, clock: new FakeClock(), host: `host-${String(index)}` },
          readDisk: (target) => {
            const freeBytes = free[target] ?? null;
            return Promise.resolve(
              freeBytes === null ? null : { totalBytes: 2 * roomy, freeBytes },
            );
          },
        });
        return gate?.();
      };
      assert.deepEqual(await ask(), CHECKOUT_KINDS);
      assert.deepEqual(await ask(), CHECKOUT_KINDS);
      assert.deepEqual(
        log.events.map(({ name, fields }) => [name, fields["reason"]]),
        [["disk.blocked", reason]],
      );
    }
  });
});
