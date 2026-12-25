import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { claimRoots } from "../../../src/cli/compose/cleanup.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { HailConfig } from "../../../src/config/types.js";
import { readInstallationId } from "../../../src/core/installation.js";
import { minimal } from "../../config/fixtures.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { linkDir, useTempRoot, writeFile } from "../../util/fsRemove.support.js";

const MARKER = ".hail-root";
const DIRS = [
  "host/cache",
  "host/jobs",
  "host/runs",
  "host/threads",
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
        return true;
      });
      assert.deepEqual(await marked(base), ["work/deps"]);
    });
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
