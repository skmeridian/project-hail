import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";

import { siteChangeTasksOf } from "../../../src/cli/compose/scheduled.js";
import { createSiteChangesTask } from "../../../src/cli/compose/siteChangesTask.js";
import type { SiteChangesTaskDeps } from "../../../src/cli/compose/siteChangesTask.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { StoredSiteChange } from "../../../src/core/siteTree.js";
import { signMessage } from "../../../src/web/changeMessage.js";
import { minimal } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";

const NOW = new Date("2031-01-02T12:00:00.000Z");
const WIDGETS = "octo-org/widgets";
const GADGETS = "octo-org/gadgets";
const pair = generateKeyPairSync("ed25519");
const PRIVATE =
  "ed25519-private:" +
  pair.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64url");
const PUBLIC =
  "ed25519-public:" +
  pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64url");
const idOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Told {
  readonly repo?: string;
  readonly revision?: number;
  readonly path?: string;
}
function orderRow(n: number, number = 12, kind = "issue") {
  const raw = JSON.stringify({
    ...{ schema: 1, site: "https://site.example", id: idOf(n), account: "1001" },
    ...{ at: NOW.toISOString(), revision: 0 },
    order: [{ repo: WIDGETS, kind, number, seen: null, to: { kind: "next", position: null } }],
  });
  return { id: idOf(n), raw, signature: signMessage(PRIVATE, raw), receivedAt: NOW };
}
function row(
  n: number,
  {
    repo = WIDGETS,
    revision = 0,
    path = "build.attempts",
    site = "https://site.example",
  }: Told & { site?: string } = {},
) {
  const raw = JSON.stringify({
    ...{ schema: 1, site, id: idOf(n), account: "1001" },
    ...{ at: NOW.toISOString(), revision },
    set: [{ repo, path, value: 1, until: null }],
  });
  return { id: idOf(n), raw, signature: signMessage(PRIVATE, raw), receivedAt: NOW };
}

/** A store that keeps the list and what became of each message. */
function world(rows: ReturnType<typeof row>[], patch: Partial<SiteChangesTaskDeps> = {}) {
  const raw = minimal({
    repos: { [WIDGETS]: { mode: "shadow" }, [GADGETS]: { mode: "shadow" } },
    website: {
      push: {
        url: "https://site.example/snapshot",
        readers: [{ accounts: ["1001"], repos: "all" }],
      },
      local: { origin: "http://localhost:4300", readers: [{ accounts: ["1001"], repos: "all" }] },
      changes: { enabled: true, accounts: ["1001"], public_keys: [PUBLIC] },
    },
  });
  const ends: string[] = [];
  const moved: unknown[] = [];
  const asked: string[] = [];
  let changes: readonly StoredSiteChange[] = [];
  let revision = 0;
  const log = new MemoryLogger();
  const task = createSiteChangesTask({
    file: () => Promise.resolve({ raw, config: parseConfig(raw) }),
    tree: () => Promise.resolve({ state: "tree", tree: { revision, changes } }),
    repoIdOf: ({ slug }) => Promise.resolve(`id of ${slug}`),
    lookAgain: (threadKey, head) => {
      ends.push(`look ${threadKey} ${head}`);
      return Promise.resolve();
    },
    permissionOf: ({ slug }) => {
      asked.push(slug);
      return Promise.resolve("maintain");
    },
    store: {
      waiting: () => Promise.resolve(rows),
      turnDown: (id, reason) => {
        ends.push(`${id.slice(-1)} ${reason}`);
        return Promise.resolve(true);
      },
      applyOrder: (id, { account, moved: all }) => {
        moved.push(account, ...all);
        if (JSON.stringify(all).includes("13")) return Promise.resolve("not-found");
        ends.push(`${id.slice(-1)} moved`);
        const wake = all.flatMap((one) =>
          "threadKey" in one ? [{ threadKey: one.threadKey, head: "aaa" }] : [],
        );
        return Promise.resolve({ wake });
      },
      apply: (id, next) => {
        ({ changes } = next);
        revision += 1;
        ends.push(`${id.slice(-1)} applied`);
        return Promise.resolve(revision);
      },
    },
    ...patch,
  });
  const run = () =>
    task.run({ clock: new FakeClock(NOW), log, signal: new AbortController().signal });
  return { run, ends, moved, asked, log };
}

describe("site.changes", () => {
  it("runs for a website at Cloudflare and for one on this computer, and for none", () => {
    const readers = [{ accounts: ["1001"], repos: "all" }];
    const changes = { enabled: true, accounts: ["1001"], public_keys: [PUBLIC] };
    const tasksWith = (site: Record<string, unknown>) =>
      siteChangeTasksOf(
        parseConfig(minimal({ website: { ...site, changes } })),
        {} as Parameters<typeof siteChangeTasksOf>[1],
        () => assert.fail("read"),
      ).length;
    const local = { local: { origin: "http://localhost:4300", readers } };
    const push = { push: { url: "https://site.example/snapshot", readers } };
    assert.deepEqual([local, push, {}].map(tasksWith), [1, 1, 0]);
  });

  it("judges each change against the list as the one before it left it", async () => {
    const { run, ends, asked } = world([
      row(1),
      row(2, { repo: GADGETS }),
      row(3, { repo: GADGETS, revision: 1 }),
    ]);
    const report = await run();
    assert.deepEqual(ends, ["1 applied", "2 changed-meanwhile", "3 applied"]);
    assert.deepEqual(report.counts, { applied: 2, refused: 1, waiting: 0 });
    assert.deepEqual(asked, [WIDGETS, GADGETS]);
  });

  it("lets a change wait whose rights nobody can say, and goes on with the next", async () => {
    let questions = 0;
    const { run, ends } = world([row(1), row(2), row(3, { repo: GADGETS })], {
      permissionOf: ({ slug }) => {
        questions += 1;
        return slug === WIDGETS ? Promise.reject(new Error("gone")) : Promise.resolve("admin");
      },
    });
    assert.deepEqual((await run()).counts, { applied: 1, refused: 0, waiting: 2 });
    assert.deepEqual(ends, ["3 applied"]);
    assert.equal(questions, 2);
  });

  it("reaches a change behind more unreadable ones than it settles in one run", async () => {
    const stuck = Array.from({ length: 25 }, (_, at) => row(at + 1));
    const { run } = world([...stuck, row(26, { repo: GADGETS })], {
      permissionOf: ({ slug }) =>
        slug === WIDGETS ? Promise.reject(new Error("gone")) : Promise.resolve("admin"),
    });
    assert.deepEqual((await run()).counts, { applied: 1, refused: 0, waiting: 25 });
  });

  it("moves an issue by the lasting id of its repository, and says why when it cannot", async () => {
    const { run, ends, moved, log } = world([orderRow(1), orderRow(2, 13)]);
    assert.deepEqual((await run()).counts, { applied: 1, refused: 1, waiting: 0 });
    assert.deepEqual(ends, ["1 moved", "2 not-found"]);
    assert.deepEqual(moved.slice(0, 2), [
      "1001",
      {
        issue: { forge: "main", repoId: `id of ${WIDGETS}`, number: 12 },
        ...{ seen: null, to: { kind: "next", position: null } },
      },
    ]);
    assert.equal(JSON.stringify(log).includes(`${WIDGETS}#12`), true);
  });

  it("moves a pull request by its key and asks for a look, also when no id can be read", async () => {
    const { run, ends, moved } = world([orderRow(1, 7, "pull-request")], {
      repoIdOf: () => Promise.reject(new Error("gone")),
    });
    assert.deepEqual((await run()).counts, { applied: 1, refused: 0, waiting: 0 });
    assert.deepEqual(ends, ["1 moved", `look ${WIDGETS}#7 aaa`]);
    const to = { kind: "next", position: null };
    assert.deepEqual(moved, ["1001", { threadKey: `${WIDGETS}#7`, seen: null, to }]);
  });

  it("lets a move wait while the repository cannot be read", async () => {
    const { run, ends } = world([orderRow(1), row(2)], {
      repoIdOf: () => Promise.reject(new Error("gone")),
    });
    assert.deepEqual((await run()).counts, { applied: 1, refused: 0, waiting: 1 });
    assert.deepEqual(ends, ["2 applied"]);
  });

  it("does nothing while the file cannot be used", async () => {
    const { run, ends, log } = world([row(1)], {
      file: () => Promise.reject(new Error("line 4: marked text")),
    });
    assert.deepEqual((await run()).counts, { failed: 1 });
    assert.deepEqual(ends, []);
    assert.equal(JSON.stringify(log).includes("marked text"), false);
  });

  it("reads no file while nothing waits", async () => {
    const { run } = world([], { file: () => Promise.reject(new Error("read")) });
    assert.equal((await run()).counts, undefined);
  });

  it("repeats nothing of a message in the log but known paths", async () => {
    const forged = { ...row(1), raw: row(1).raw.replace("1001", "1002") };
    const { run, ends, log } = world([forged, row(2, { path: "marked.path" })]);
    await run();
    assert.deepEqual(ends, ["1 signature", "2 path"]);
    assert.equal(JSON.stringify(log).includes("marked"), false);
  });

  it("accepts a message for either configured website origin", async () => {
    for (const site of ["https://site.example", "http://localhost:4300"]) {
      const { run, ends } = world([row(1, { site })]);
      assert.deepEqual((await run()).counts, { applied: 1, refused: 0, waiting: 0 });
      assert.deepEqual(ends, ["1 applied"]);
    }
  });

  it("refuses an unconfigured website origin", async () => {
    const { run, ends } = world([row(1, { site: "https://other.example" })]);
    assert.deepEqual((await run()).counts, { applied: 0, refused: 1, waiting: 0 });
    assert.deepEqual(ends, ["1 site"]);
  });

  it("refuses a message when neither website origin is configured", async () => {
    const { run, ends } = world([row(1)], {
      file: () => {
        const raw = minimal({
          repos: { [WIDGETS]: { mode: "shadow" } },
          website: { changes: { enabled: true, accounts: ["1001"], public_keys: [PUBLIC] } },
        });
        return Promise.resolve({ raw, config: parseConfig(raw) });
      },
    });
    assert.deepEqual((await run()).counts, { applied: 0, refused: 1, waiting: 0 });
    assert.deepEqual(ends, ["1 site"]);
  });
});
