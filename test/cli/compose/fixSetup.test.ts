import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { checkRig, js, PLANTED } from "./fixChecks.support.js";

const IGNORES = { ".gitignore": "installed/\n" };

describe("the setup in the fixer's checkout", () => {
  const { open, started, root } = checkRig();
  const never = (): AbortSignal => new AbortController().signal;
  const has = (file: string): Promise<boolean> =>
    access(file).then(
      () => true,
      () => false,
    );

  it("leaves what is ignored for the agent, and nothing else gets into the fix", async () => {
    const install = js(
      "install",
      `const fs = require("fs"); fs.mkdirSync("installed"); fs.writeFileSync("installed/tool", ""); fs.writeFileSync("src/a.txt", "rewritten"); fs.writeFileSync("new.lock", "");`,
    );
    const { checkout, tracker } = await open({ setup: [install] }, never(), false, IGNORES);
    try {
      const head = await checkout.head();
      assert.deepEqual(await checkout.prepare(never()), { kind: "ready" });
      assert.equal(await has(path.join(checkout.cwd, "installed", "tool")), true);
      assert.equal(await checkout.commitLeftovers(), false, "there is nothing to commit");
      assert.equal(await checkout.head(), head);
      await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n");
      assert.equal(await checkout.commitLeftovers(), true);
      const diff = await checkout.pendingDiff();
      assert.match(diff, /^\+fixed$/mu);
      assert.doesNotMatch(diff, /rewritten|new\.lock|installed/u);
    } finally {
      await checkout.release();
    }
    assert.deepEqual(tracker.active(), []);
  });

  it("names the command that failed, runs none after it, and still cleans up", async () => {
    const broken = js("broken", `require("fs").writeFileSync("left", ""); process.exit(1)`);
    const { checkout } = await open({ setup: [broken, js("next", "")] });
    try {
      assert.deepEqual(await checkout.prepare(never()), { kind: "failed", command: "broken" });
      assert.equal(started.length, 1);
      assert.equal(await has(path.join(checkout.cwd, "left")), false);
    } finally {
      await checkout.release();
    }
  });

  it("gets no credential, and a home that is not the agent's", async () => {
    const seen = path.join(root().dir, "seen.json");
    const dump = js(
      "dump",
      `require("fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env))`,
    );
    const { checkout } = await open({ setup: [dump] });
    try {
      assert.deepEqual(await checkout.prepare(never()), { kind: "ready" });
      const text = await readFile(seen, "utf8");
      assert.ok(!text.includes(PLANTED));
      const home = started[0]?.env["HOME"] ?? started[0]?.env["USERPROFILE"];
      assert.equal(home, path.join(checkout.scratchDir, "setup", "home"));
    } finally {
      await checkout.release();
    }
  });

  it("runs nothing without a setup", async () => {
    const { checkout } = await open({ setup: [] });
    try {
      assert.deepEqual(await checkout.prepare(never()), { kind: "ready" });
      assert.deepEqual(started, []);
    } finally {
      await checkout.release();
    }
  });

  it("gives up a checkout that a command may still write to, and leaves it to the janitor", async () => {
    const { checkout, tracker } = await open({ setup: [js("install", "")] }, never(), true);
    assert.deepEqual(await checkout.prepare(never()), { kind: "unusable" });
    await checkout.release();
    assert.ok(tracker.active().some(({ kind }) => kind === "workspace"));
  });

  it("ends with the job", async () => {
    const { checkout } = await open({ setup: [js("slow", "setInterval(() => {}, 1000)")] });
    const stop = new AbortController();
    const poll = setInterval(() => {
      if (started.length > 0) stop.abort();
    }, 50);
    try {
      await assert.rejects(checkout.prepare(stop.signal), { name: "AbortError" });
    } finally {
      clearInterval(poll);
      await checkout.release();
    }
  });
});
