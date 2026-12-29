import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { formatJanitorReport } from "../../src/core/janitorReport.js";
import { runJanitor } from "../../src/core/janitorRun.js";
import { RootConfigError, ensureManagedRoot } from "../../src/core/janitorScan.js";
import { ROOT_MARKER } from "../../src/core/janitorTypes.js";
import type { OwnerRef, ResourceFilter, ResourceRecord } from "../../src/core/resources.js";
import { age, exists, linkDir, useTempRoot, writeFile } from "../util/fsRemove.support.js";
import { DAY, HOST, HOUR, INSTALLATION, MINUTE, makeWorld, outcome } from "./janitorRun.support.js";

const job = (id: string): OwnerRef => ({ kind: "job", id, lease: "1" });
const THREAD: OwnerRef = { kind: "thread", id: "octo-org/widgets#7" };

describe("runJanitor: crashes", () => {
  const temp = useTempRoot("gc-crash");

  it("removes the workspace of a job that crashed after registering it", async () => {
    const world = await makeWorld(temp);
    const crashed = await world.workspace("ws-crashed", job("41"), 5000);
    const running = await world.workspace("ws-running", job("42"), 700);
    world.leases.set(job("42"));
    world.advance(10 * MINUTE);

    const report = await runJanitor(world.deps());

    assert.deepEqual(outcome(report), ["done owner-gone ws-crashed"]);
    assert.equal(report.bytes, 5000);
    assert.equal(await exists(crashed.locator), false);
    assert.equal(await exists(running.locator), true);
    assert.equal((await world.store.get(crashed.id))?.state, "released");
    assert.equal((await world.store.get(running.id))?.state, "active");
    assert.equal(report.counts["done"], 1);
    await world.destroy();
  });

  it("opens an agent-owned workspace before removal and retries if opening fails", async () => {
    const world = await makeWorld(temp);
    const crashed = await world.workspace("ws-agent-owned", job("43"));
    world.advance(10 * MINUTE);
    let attempts = 0;
    const openPath = (directory: string): Promise<void> => {
      assert.equal(directory, crashed.locator);
      attempts += 1;
      if (attempts === 1) throw new Error("launcher unavailable");
      return Promise.resolve();
    };

    const first = await runJanitor(world.deps({ openPath }));
    assert.equal(first.counts["failed"], 1);
    assert.equal(await exists(crashed.locator), true);
    assert.notEqual(await world.store.get(crashed.id), null);
    const second = await runJanitor(world.deps({ openPath }));
    assert.equal(second.counts["done"], 1);
    assert.equal(attempts, 2);
    assert.equal(await exists(crashed.locator), false);
    await world.destroy();
  });

  it("ends the runs of a vanished host first and reclaims what they own in the same run", async () => {
    const world = await makeWorld(temp);
    const gone: OwnerRef = { kind: "run", id: "run-gone" };
    const alive: OwnerRef = { kind: "run", id: "run-alive" };
    await world.workspace("ws-gone", gone);
    await world.workspace("ws-alive", alive);
    world.leases.set(gone, alive);
    world.runs.abandoned.add(gone.id);
    world.advance(10 * MINUTE);

    assert.deepEqual((await runJanitor(world.deps(), { dryRun: true })).items, []);
    assert.deepEqual(world.runs.asked, [], "a dry run ends nothing");

    world.runs.failing = true;
    assert.deepEqual((await runJanitor(world.deps())).items, [], "a failure condemns nothing");
    world.runs.failing = false;

    const report = await runJanitor(world.deps({ policy: { runLostAfterMs: 90_000 } }));
    assert.deepEqual(outcome(report), ["done owner-gone ws-gone"]);
    assert.equal(world.runs.asked.at(-1), 90);
    assert.deepEqual(
      world.events.filter((event) => event.name.startsWith("gc.runs")),
      [
        { name: "gc.runs.failed", fields: { error: "run table unreachable" } },
        { name: "gc.runs.lost", fields: { count: 1, runs: "run-gone" } },
      ],
    );
    await world.destroy();
  });

  it("removes a directory left by a crash that never reached the ledger", async () => {
    const world = await makeWorld(temp);
    const stale = path.join(world.work, "octo-org", "ws-unknown");
    const young = path.join(world.work, "just-created");
    await writeFile(path.join(stale, "big.bin"), 9000);
    await writeFile(path.join(young, "a.txt"), 10);
    await age(path.join(stale, "big.bin"), 3 * HOUR);
    await age(stale, 3 * HOUR);
    await age(path.dirname(stale), 3 * HOUR);

    const report = await runJanitor(world.deps());

    assert.deepEqual(outcome(report), ["done orphan octo-org"]);
    assert.equal(report.bytes, 9000);
    assert.equal(await exists(path.dirname(stale)), false);
    assert.equal(await exists(young), true, "inside the grace period");
    assert.equal(await exists(path.join(world.work, ROOT_MARKER)), true);
    await world.destroy();
  });

  it("sweeps an untracked sibling beside a live workspace without touching the workspace", async () => {
    const world = await makeWorld(temp);
    const live = await world.workspace(path.join("octo-org", "ws-live"), job("42"));
    world.leases.set(job("42"));
    const sibling = path.join(world.work, "octo-org", "ws-dead");
    await writeFile(path.join(sibling, "x"), 50);
    await age(path.join(sibling, "x"), DAY);
    await age(sibling, DAY);

    const report = await runJanitor(world.deps());

    assert.deepEqual(outcome(report), ["done orphan ws-dead"]);
    assert.equal(await exists(path.join(live.locator, "file.txt")), true);
    await world.destroy();
  });

  it("converges: a second run finds nothing left to do", async () => {
    const world = await makeWorld(temp);
    await world.workspace("ws-a", job("1"));
    await world.workspace("ws-b", job("2"));
    world.advance(HOUR);
    assert.equal((await runJanitor(world.deps())).counts["done"], 2);
    const again = await runJanitor(world.deps());
    assert.deepEqual(again.items, []);
    assert.deepEqual(await fs.readdir(world.work), [ROOT_MARKER]);
    await world.destroy();
  });

  it("removes each resource once when two janitors run at the same time", async () => {
    const world = await makeWorld(temp);
    for (let index = 0; index < 6; index += 1)
      await world.workspace(`ws-${String(index)}`, job("9"));
    world.advance(HOUR);

    const reports = await Promise.all([runJanitor(world.deps()), runJanitor(world.deps())]);

    const all = reports.flatMap((report) => report.items);
    assert.equal(all.filter((item) => item.status === "failed").length, 0);
    assert.ok(all.filter((item) => item.status === "done").length >= 6);
    assert.equal(world.store.all().filter((row) => row.state !== "released").length, 0);
    assert.deepEqual(await fs.readdir(world.work), [ROOT_MARKER]);
    await world.destroy();
  });
});

describe("runJanitor: safety", () => {
  const temp = useTempRoot("gc-safety");

  it("a dry run changes nothing on disk or in the ledger, and reports the bytes", async () => {
    const world = await makeWorld(temp);
    const crashed = await world.workspace("ws-crashed", job("41"), 4096);
    const orphan = path.join(world.work, "orphan");
    await writeFile(path.join(orphan, "o"), 1000);
    await age(path.join(orphan, "o"), DAY);
    await age(orphan, DAY);
    world.advance(10 * MINUTE);
    const before = JSON.stringify(world.store.all());

    const report = await runJanitor(world.deps(), { dryRun: true });

    assert.deepEqual(outcome(report), ["planned orphan orphan", "planned owner-gone ws-crashed"]);
    assert.equal(report.bytes, 5096);
    assert.equal(report.diskAfter, null);
    assert.equal(await exists(crashed.locator), true);
    assert.equal(await exists(orphan), true);
    assert.equal(JSON.stringify(world.store.all()), before);
    assert.deepEqual(await world.store.listHosts(), [], "not even a heartbeat");

    const text = formatJanitorReport(report);
    assert.match(text, /dry run: nothing was changed/u);
    assert.match(text, /would remove: workspace .*ws-crashed \(owner-gone, 4\.0 KiB\)/u);
    assert.match(text, /would remove: untracked work entry .*orphan \(orphan, 1000 B\)/u);
    assert.match(text, /total: dry run: 2 removals planned, 5\.0 KiB/u);
    await world.destroy();
  });

  it("does not wipe a shared store reached through a junction inside a workspace", async () => {
    const world = await makeWorld(temp);
    const sharedStore = path.join(world.base, "shared-store");
    await writeFile(path.join(sharedStore, "package", "index.js"), 2048);
    const crashed = await world.workspace("ws-crashed", job("41"), 10);
    await linkDir(sharedStore, path.join(crashed.locator, "node_modules"));
    const orphan = path.join(world.work, "orphan");
    await fs.mkdir(orphan);
    await linkDir(sharedStore, path.join(orphan, "deps"));
    await age(orphan, DAY);
    world.advance(DAY + HOUR);

    const report = await runJanitor(world.deps());

    assert.equal(report.counts["failed"], 0);
    assert.equal(await exists(crashed.locator), false);
    assert.equal(await exists(orphan), false);
    assert.equal(await exists(path.join(sharedStore, "package", "index.js")), true);
    assert.equal(report.bytes, 10, "bytes behind a link are never counted as freed");
    await world.destroy();
  });

  it("refuses a ledger row that points outside every managed root", async () => {
    const world = await makeWorld(temp);
    const outside = path.join(world.base, "not-ours");
    await writeFile(path.join(outside, "precious.txt"), 10);
    const rogue = await world.store.register({
      kind: "workspace",
      locator: outside,
      host: HOST,
      owner: job("41"),
    });
    await world.workspace("ws-crashed", job("41"));
    world.advance(HOUR);

    const report = await runJanitor(world.deps());

    assert.deepEqual(outcome(report), ["done owner-gone ws-crashed", "failed owner-gone not-ours"]);
    assert.equal(await exists(path.join(outside, "precious.txt")), true);
    const row = await world.store.get(rogue.id);
    assert.equal(row?.state, "releasing");
    assert.equal(row?.attempts, 1);
    assert.match(row?.error ?? "", /outside every managed root/u);
    assert.ok(world.events.some((event) => event.name === "gc.failed"));
    await world.destroy();
  });

  it("does not sweep a root without the marker, but still releases what the ledger names", async () => {
    const world = await makeWorld(temp);
    await fs.rm(path.join(world.work, ROOT_MARKER));
    const stray = path.join(world.work, "someones-files");
    await writeFile(path.join(stray, "doc"), 10);
    await age(path.join(stray, "doc"), 30 * DAY);
    await age(stray, 30 * DAY);
    const crashed = await world.workspace("ws-crashed", job("41"));
    world.advance(HOUR);

    const report = await runJanitor(world.deps());

    assert.deepEqual(outcome(report), ["done owner-gone ws-crashed"]);
    assert.equal(await exists(stray), true);
    assert.equal(await exists(crashed.locator), false);
    assert.ok(report.warnings.some((warning) => warning.code === "root-unmanaged"));
    await world.destroy();
  });

  it("keeps everything job-owned when leases cannot be read", async () => {
    const world = await makeWorld(temp);
    const maybeLive = await world.workspace("ws-unknown", job("41"));
    world.leases.failing = true;
    world.advance(HOUR);

    const report = await runJanitor(world.deps());

    assert.deepEqual(report.items, []);
    assert.equal(await exists(maybeLive.locator), true);
    assert.ok(report.warnings.some((warning) => warning.code === "owners-unreadable"));
    await world.destroy();
  });

  it("reads the ledger before the leases, so a job that starts in between is seen alive", async () => {
    const world = await makeWorld(temp);
    await world.workspace("ws", job("41"));
    world.advance(HOUR);
    const order: string[] = [];
    const store = Object.create(world.store) as typeof world.store;
    store.list = (filter?: ResourceFilter) => {
      order.push("ledger");
      return world.store.list(filter);
    };
    const leases = {
      liveOwners: (owners: readonly OwnerRef[]) => {
        order.push("leases");
        return world.leases.liveOwners(owners);
      },
    };
    await runJanitor(world.deps({ store, leases }), { dryRun: true });
    assert.deepEqual(order.slice(0, 2), ["ledger", "leases"]);
    await world.destroy();
  });

  it("skips an orphan that a job registered between the scan and the removal", async () => {
    const world = await makeWorld(temp);
    const target = path.join(world.work, "reused-name");
    await writeFile(path.join(target, "x"), 10);
    await age(path.join(target, "x"), DAY);
    await age(target, DAY);
    const late: ResourceRecord = {
      ...(await world.store.register({
        kind: "workspace",
        locator: path.join(world.base, "placeholder"),
        host: HOST,
        owner: job("42"),
      })),
      locator: target,
    };
    world.leases.set(job("42"));
    const store = Object.create(world.store) as typeof world.store;
    // The first read (the plan) misses the row; the re-check before deleting sees it.
    let reads = 0;
    store.list = () => Promise.resolve((reads += 1) === 1 ? [] : [late]);

    const report = await runJanitor(world.deps({ store }));

    assert.deepEqual(outcome(report), ["skipped orphan reused-name"]);
    assert.equal(report.items[0]?.detail, "registered since the scan");
    assert.equal(await exists(path.join(target, "x")), true);
    await world.destroy();
  });

  it("keeps the workspace another host registered on a shared volume, live or not", async () => {
    const world = await makeWorld(temp);
    for (const [name, owner] of [
      ["ws-live", job("50")],
      ["ws-ended", job("51")],
    ] as const) {
      const locator = path.join(world.work, name);
      await world.store.register({ kind: "workspace", locator, host: "worker-b", owner });
      await writeFile(path.join(locator, "file.txt"), 10);
      await age(path.join(locator, "file.txt"), DAY);
      await age(locator, DAY);
    }
    world.leases.set(job("50"));

    // An agent that only reads for hours writes nothing, so age alone says nothing.
    assert.deepEqual((await runJanitor(world.deps())).items, []);
    assert.equal(await exists(path.join(world.work, "ws-live", "file.txt")), true);
    assert.equal(await exists(path.join(world.work, "ws-ended", "file.txt")), true);
    await world.destroy();
  });

  it("touches nothing in another installation's directory, not even what a row names", async () => {
    const world = await makeWorld(temp);
    const stray = path.join(world.work, "their-checkout", "doc");
    await writeFile(stray, 10);
    await age(stray, 30 * DAY);
    await age(path.dirname(stray), 30 * DAY);
    await world.workspace("ws-crashed", job("41"));
    world.advance(HOUR);

    const report = await runJanitor(world.deps({ installation: "installation-b" }));

    assert.deepEqual(outcome(report), ["failed owner-gone ws-crashed"]);
    assert.equal(await exists(stray), true);
    assert.equal(await exists(path.join(world.work, "ws-crashed", "file.txt")), true);
    assert.deepEqual(
      report.warnings.map((warning) => warning.code),
      ["root-foreign", "root-foreign", "root-foreign"],
    );
    await world.destroy();
  });

  it("neither lists nor deletes through a managed root that is a link", async () => {
    const world = await makeWorld(temp);
    const elsewhere = path.join(world.base, "elsewhere");
    await ensureManagedRoot({ role: "work", path: elsewhere }, INSTALLATION);
    const stray = path.join(elsewhere, "precious", "doc");
    await writeFile(stray, 10);
    await age(stray, 30 * DAY);
    await age(path.dirname(stray), 30 * DAY);
    await fs.rm(world.work, { recursive: true });
    await linkDir(elsewhere, world.work);
    // Registered under the root as written; it exists only behind the link.
    await world.workspace("ws-crashed", job("41"));
    world.advance(HOUR);

    const report = await runJanitor(world.deps());

    assert.deepEqual(outcome(report), ["failed owner-gone ws-crashed"]);
    assert.equal(await exists(stray), true);
    assert.equal(await exists(path.join(elsewhere, "ws-crashed", "file.txt")), true);
    assert.ok(report.warnings.some((warning) => warning.code === "root-unreadable"));
    await fs.unlink(world.work);
    await world.destroy();
  });

  it("says nothing about a missing marker in a root that is empty or not made yet", async () => {
    const world = await makeWorld(temp);
    await fs.rm(path.join(world.work, ROOT_MARKER));
    await fs.rm(world.cache, { recursive: true });
    assert.deepEqual((await runJanitor(world.deps())).warnings, []);
    await world.destroy();
  });

  it("skips a planned release when the resource was used after the plan was made", async () => {
    const world = await makeWorld(temp);
    const kept = await world.workspace("ws-kept", THREAD);
    world.advance(2 * DAY); // past its default expiry
    const store = Object.create(world.store) as typeof world.store;
    store.listHosts = async () => {
      await world.store.hold(kept.id, job("77")); // a job picks it up mid-run
      return world.store.listHosts();
    };

    const report = await runJanitor(world.deps({ store }));

    assert.deepEqual(outcome(report), ["skipped expired ws-kept"]);
    assert.equal(await exists(kept.locator), true);
    assert.equal((await world.store.get(kept.id))?.state, "active");
    await world.destroy();
  });

  it("stops between actions when aborted and leaves the rest for the next run", async () => {
    const world = await makeWorld(temp);
    const a = await world.workspace("ws-a", job("1"));
    world.advance(HOUR);
    const controller = new AbortController();
    controller.abort();
    const report = await runJanitor(world.deps(), { signal: controller.signal });
    assert.deepEqual(outcome(report), ["skipped owner-gone ws-a"]);
    assert.equal(await exists(a.locator), true);
    assert.equal((await runJanitor(world.deps())).counts["done"], 1);
    await world.destroy();
  });

  it("rejects roots that contain one another before touching anything", async () => {
    const world = await makeWorld(temp);
    const nested = [
      { role: "work" as const, path: world.work },
      { role: "cache" as const, path: path.join(world.work, "cache") },
    ];
    await assert.rejects(runJanitor(world.deps({ roots: nested })), RootConfigError);
    await assert.rejects(
      runJanitor(world.deps({ roots: [{ role: "work", path: path.parse(world.work).root }] })),
      RootConfigError,
    );
    assert.equal(world.leases.calls, 0);
    await world.destroy();
  });
});

describe("ensureManagedRoot", () => {
  const temp = useTempRoot("gc-root");

  it("creates and marks a new root, and is idempotent", async () => {
    const base = await temp.dir("base");
    const root = { role: "work" as const, path: path.join(base, "deep", "work") };
    await ensureManagedRoot(root, INSTALLATION);
    await ensureManagedRoot(root, INSTALLATION);
    assert.deepEqual(await fs.readdir(root.path), [ROOT_MARKER]);
    await fs.rm(base, { recursive: true });
  });

  it("does not adopt a directory that already holds other files", async () => {
    const base = await temp.dir("base");
    await writeFile(path.join(base, "thesis.txt"), 10);
    assert.equal(await ensureManagedRoot({ role: "work", path: base }, INSTALLATION), "unmarked");
    assert.deepEqual(await fs.readdir(base), ["thesis.txt"]);
    await fs.rm(base, { recursive: true });
  });

  it("knows its own marker, another installation's, and one that names nobody", async () => {
    const base = await temp.dir("base");
    const root = { role: "work" as const, path: path.join(base, "work") };
    assert.equal(await ensureManagedRoot(root, INSTALLATION), "ours");
    assert.equal(await ensureManagedRoot(root, INSTALLATION), "ours");
    assert.equal(await ensureManagedRoot(root, "installation-b"), "foreign");
    const marker = path.join(root.path, ROOT_MARKER);
    await fs.writeFile(marker, `managed by Hail\r\ninstallation: ${INSTALLATION}\r\n`);
    assert.equal(await ensureManagedRoot(root, INSTALLATION), "ours", "CRLF is accepted");
    await fs.writeFile(marker, "managed by Hail\n");
    assert.equal(await ensureManagedRoot(root, INSTALLATION), "unmarked");
    await linkDir(root.path, path.join(base, "link"));
    const link = { role: "work" as const, path: path.join(base, "link") };
    assert.equal(await ensureManagedRoot(link, INSTALLATION), "linked");
    await fs.rm(base, { recursive: true });
  });

  it("refuses a shallow or relative root", async () => {
    await assert.rejects(
      ensureManagedRoot({ role: "work", path: "work" }, INSTALLATION),
      RootConfigError,
    );
    await assert.rejects(
      ensureManagedRoot({ role: "work", path: path.resolve("/hail") }, INSTALLATION),
      RootConfigError,
    );
  });
});
