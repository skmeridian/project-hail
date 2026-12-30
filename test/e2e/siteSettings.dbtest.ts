import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, it } from "node:test";

import { PgRuntimeConfigStore } from "../../src/core/runtimeConfig.js";
import { SITE_TREE_KEY } from "../../src/core/siteTree.js";
import { Loop } from "./support/loop.js";

const AGENTS = "roles.review.agents";

describe("settings changed on the website, with a real worker", () => {
  let loop: Loop | undefined;
  afterEach(() => loop?.close());

  it("choose the agent, and start none when they do not fit until they are reset", async () => {
    loop = await Loop.start("shadow", 1, { website: { changes: { enabled: true } } });
    const { db } = loop.db;
    const store = async (value: string[]): Promise<void> => {
      const change = { repo: null, path: AGENTS, value, by: "1001" };
      const changes = [{ ...change, at: "2031-01-02T12:00:00.000Z", until: null }];
      const tree = { version: 1, revision: 4, changes };
      await new PgRuntimeConfigStore(db).set(SITE_TREE_KEY, tree, "operator");
    };
    const runners = async (): Promise<unknown[]> =>
      (await db.query("SELECT runner FROM agent_run ORDER BY started_at")).rows;
    const worker = ["worker", "--mode", "drain", "--capabilities", "agent"];

    await store(["nobody"]);
    await loop.poll();
    const refused = await loop.hail(...worker);
    assert.deepEqual(await runners(), [], refused.text);
    assert.match(refused.text, /starts no agent/u);
    assert.match(refused.text, /"config\.site-refused\.warn".*roles\.review\.agents/u);
    assert.doesNotMatch(refused.text, /nobody/u);
    const checked = await loop.hail("config", "check", loop.configFile, "--stored");
    assert.equal(checked.code, 1, checked.text);
    assert.match(checked.text, /nobody/u);

    // The file names `checker`.
    await store(["other"]);
    const used = await loop.hail(...worker);
    assert.deepEqual((await runners())[0], { runner: "other" }, await loop.trace(used.text));
    assert.match(used.text, /"website_changes":"applied","website_revision":4/u);

    const reset = await loop.hail("config", "reset-website", "--yes");
    assert.equal(reset.code, 0, reset.text);
    const after = await loop.hail("config", "check", loop.configFile, "--stored");
    assert.equal(after.text, "website changes: none\n");
  });

  it("a running worker and the event receiver end when a change ended", async () => {
    loop = await Loop.start("shadow", 1, { website: { changes: { enabled: true } } });
    const original = await readFile(loop.configFile, "utf8");
    const served = original.replace(
      /"webhook":\{"enabled":false\}/u,
      '"webhook":{"enabled":true,"secret":"${env:HAIL_WEBHOOK_SECRET}"}',
    );
    assert.notEqual(served, original);
    await writeFile(loop.configFile, served);
    const now = Date.now();
    const [at, until] = [new Date(now).toISOString(), new Date(now + 10_000).toISOString()];
    const change = { repo: null, path: AGENTS, value: ["checker"], by: "1001", at, until };
    const store = new PgRuntimeConfigStore(loop.db.db);
    await store.set(SITE_TREE_KEY, { version: 1, revision: 1, changes: [change] }, "operator");
    const all = [
      loop.start("worker", "--mode", "loop", "--capabilities", "short"),
      loop.start("serve", "--port", "0"),
    ];
    for (const { ended } of all) {
      const { code, text } = await ended;
      assert.equal(code, 0, text);
      assert.match(text, /"config\.site-changed"/u);
    }
  });

  it("a worker with refused changes comes back after they were taken away", async () => {
    loop = await Loop.start("shadow", 1, { website: { changes: { enabled: true } } });
    const change = { repo: null, path: AGENTS, value: ["nobody"], by: "1001", until: null };
    const changes = [{ ...change, at: new Date().toISOString() }];
    const store = new PgRuntimeConfigStore(loop.db.db);
    await store.set(SITE_TREE_KEY, { version: 1, revision: 1, changes }, "operator");
    const running = loop.start("worker", "--mode", "loop", "--capabilities", "short");
    await new Promise<void>((resolve) => {
      running.child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.includes("config.site-refused.warn")) resolve();
      });
    });
    const reset = await loop.hail("config", "reset-website", "--yes");
    assert.equal(reset.code, 0, reset.text);
    const { code, text } = await running.ended;
    assert.equal(code, 0, text);
    assert.match(text, /"config\.site-refused\.warn"[^]*"config\.site-changed"/u);
  });
});
