import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import type { HostCommand } from "../../../src/cli/compose/hostCommands.js";
import { checkRig, INSTALL, js, READS, UNFIXED } from "./fixChecks.support.js";

describe("a check that failed, run again and without the fix", () => {
  const { check, started, root } = checkRig();

  /** A command whose first `times` runs fail, wherever they run: the count stands for load or a clock. */
  let counters = 0;
  const flaky = (name: string, times: number, rest = ""): HostCommand => {
    const at = JSON.stringify(path.join(root().dir, `count-${String((counters += 1))}`));
    return js(
      name,
      `const fs = require("fs"); const n = fs.existsSync(${at}) ? fs.readFileSync(${at}, "utf8").length : 0; fs.writeFileSync(${at}, "x".repeat(n + 1)); if (n < ${String(times)}) process.exit(1); ${rest}`,
    );
  };

  it("goes on after a command that fails once and passes on the same commit, and names it", async () => {
    const run = await check({ setup: [INSTALL], commands: [flaky("once", 1), READS] });
    assert.deepEqual(run, { kind: "passed", unstable: ["once"] });
    const copies = started.map(({ cwd }) => cwd);
    assert.equal(copies.length, 5, "the start of the round is not looked at");
    assert.equal(new Set(copies).size, 2, "the second run has a copy and a setup of its own");
    const broken = js("broken", `${UNFIXED} console.log("no"); process.exit(1)`);
    assert.deepEqual(await check({ commands: [flaky("once", 1), broken] }), {
      ...{ kind: "failed", name: "broken", output: "no\n", unstable: ["once"] },
    });
  });

  it("a command that repairs what it checks does not pass the second time", async () => {
    const repairs = js(
      "repairs",
      `${UNFIXED} const fs = require("fs"); if (fs.existsSync("made")) process.exit(0); fs.writeFileSync("made", ""); process.exit(1);`,
    );
    const run = await check({ commands: [repairs] });
    assert.deepEqual(run, { kind: "failed", name: "repairs", output: "" });
  });

  it("does not blame the fix for a command that fails without it too, whatever else it broke", async () => {
    const build = js("build", 'require("fs").renameSync("installed", "built")');
    const old = js("old", 'require("fs").statSync("built"); process.exit(1)');
    const run = await check({ setup: [INSTALL], commands: [build, old, READS] });
    assert.deepEqual(run, { kind: "not-the-fix", name: "old" });
    const copies = started.map(({ cwd }) => cwd);
    assert.equal(
      copies.length,
      9,
      "three times the setup and every command up to the one that failed",
    );
    assert.equal(new Set(copies).size, 3, "each time in a copy of its own");
  });

  it("is undecided when a command before the failed one gives another answer than before", async () => {
    // Passes in its first run and fails in its second.
    const at = JSON.stringify(path.join(root().dir, "seen"));
    const turns = js(
      "turns",
      `const fs = require("fs"); if (fs.existsSync(${at})) process.exit(1); fs.writeFileSync(${at}, "");`,
    );
    const run = await check({ commands: [turns, js("broken", "process.exit(1)")] });
    const obstacle = { name: "turns", why: "unstable" };
    assert.deepEqual(run, { kind: "undecided", name: "broken", obstacle });
  });

  it("is undecided when the second run or the run without the fix gives no answer", async () => {
    const undecided = (name: string, at: string, why: string) => ({
      ...{ kind: "undecided", name, obstacle: { name: at, why } },
    });
    const hangs = "setInterval(() => {}, 1000)";
    const isFixed = 'require("fs").readFileSync("src/a.txt", "utf8") === "fixed\\n"';
    // Long enough for a run that ends by itself, also on a busy machine.
    const slow = js("slow", `if (${isFixed}) process.exit(1); ${hangs}`, 10_000);
    assert.deepEqual(await check({ commands: [slow] }), undecided("slow", "slow", "stopped"));
    const hangsNext = flaky("hangs-next", 1, hangs);
    const second = { ...hangsNext, timeoutMs: 10_000 };
    assert.deepEqual(
      await check({ commands: [second] }),
      undecided("hangs-next", "hangs-next", "stopped"),
    );
    const install = js("install", `if (!(${isFixed})) process.exit(1)`);
    const broken = js("broken", "process.exit(1)");
    assert.deepEqual(
      await check({ setup: [install], commands: [broken] }),
      undecided("broken", "install", "setup-failed"),
    );
    // The own limit of the command is a minute; the time for the comparison ends first.
    const long = js("long", `if (${isFixed}) process.exit(1); ${hangs}`);
    assert.deepEqual(
      await check({ commands: [long], recheckMs: 3_000 }),
      undecided("long", "long", "out-of-time"),
    );
    assert.deepEqual(
      await check({ commands: [broken], recheckMs: 0 }),
      undecided("broken", "broken", "out-of-time"),
    );
  });

  it("gives the second run and the run without the fix a time of their own", async () => {
    // Each takes more than half of the time, the setup included.
    const wait = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);";
    const setup = [js("install", wait)];
    const broken = js("broken", `${wait} process.exit(1)`);
    const run = await check({ setup, commands: [broken], recheckMs: 9_000 });
    assert.deepEqual(run, { kind: "not-the-fix", name: "broken" });
  });
});
