import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { fixChecksFor } from "../../../src/cli/compose/fixChecks.js";
import { parseConfig } from "../../../src/config/parse.js";
import { minimal } from "../../config/fixtures.js";
import { TEST_IDENTITY } from "../../workspace/support/harness.js";
import { checkRig, js, PLANTED, READS, UNFIXED } from "./fixChecks.support.js";

describe("the checks before a push", () => {
  const { check, started, root } = checkRig();

  it("passes when every command succeeds, after the setup, on the committed files only", async () => {
    const setup = [js("install", 'require("fs").writeFileSync("installed", "")')];
    const wants = js("wants", 'require("fs").statSync("installed")');
    assert.deepEqual(await check({ setup, commands: [READS, wants] }), { kind: "passed" });
    // What the agent only left in the tree, ignored or not, would not be pushed and does not count.
    const run = await check({ commands: [READS] }, { "src/a.txt": "broken\n" }, (cwd) =>
      writeFile(path.join(cwd, "src", "a.txt"), "fixed\n"),
    );
    assert.deepEqual(run, { kind: "failed", name: "reads", output: "saw broken\n" });
  });

  it("runs nothing on a commit with a link that leads out of its files", async () => {
    const commitLink = (target: string) => async (cwd: string) => {
      const at = { cwd, identity: TEST_IDENTITY };
      const id = await root().git.text(["hash-object", "-w", "--stdin"], { ...at, stdin: target });
      await root().git.run(["update-index", "--add", "--cacheinfo", `120000,${id},src/link`], at);
      await root().git.run(["commit", "--quiet", "-m", "a link"], at);
    };
    const fixed = { "src/a.txt": "fixed\n" };
    assert.deepEqual(await check({ commands: [READS] }, fixed, commitLink("../src/a.txt")), {
      kind: "passed",
    });
    started.length = 0;
    for (const target of ["../../../host", root().dir]) {
      const setup = [js("install", "0")];
      const run = await check({ setup, commands: [READS] }, fixed, commitLink(target));
      assert.deepEqual(run, { kind: "unknown", name: "install", why: "link-leads-out" });
    }
    assert.deepEqual(started, []);
  });

  it("stops at the first command that fails and keeps the last whole lines of its output", async () => {
    const outputOf = async (code: string) => {
      const noisy = js(
        "noisy",
        `${UNFIXED} console.log("x".repeat(5000)); ${code} process.exitCode = 1;`,
      );
      const run = await check({ commands: [noisy, READS], maxOutputChars: 20 });
      return run.kind === "failed" && run.name === "noisy" ? run.output : run;
    };
    assert.equal(await outputOf('console.log("the end");'), "the end\n");
    assert.equal(await outputOf(""), "", "a line that does not fit is left out whole");
    assert.equal(started.length, 6, "each time twice with the fix and once without it");
  });

  it("cannot tell when a command does not start, runs too long, or the setup fails", async () => {
    const missing = { name: "missing", run: ["no-such-program-anywhere"], timeoutMs: 60_000 };
    const slow = js("slow", "setInterval(() => {}, 1000)", 1_500);
    const broken = js("install", "process.exit(1)");
    const unknown = (name: string, why: string) => ({ kind: "unknown", name, why });
    assert.deepEqual(await check({ commands: [missing] }), unknown("missing", "not-started"));
    assert.deepEqual(await check({ commands: [slow] }), unknown("slow", "stopped"));
    const failed = await check({ setup: [broken], commands: [READS] });
    assert.deepEqual(failed, unknown("install", "setup-failed"));
  });

  it("keeps the copy while a command that could not be ended may still use it", async () => {
    const commands = [js("first", ""), js("second", "")];
    const never = new AbortController().signal;
    const run = await check({ commands }, undefined, undefined, never, true);
    assert.deepEqual(run, { kind: "unknown", name: "first", why: "stopped" });
  });

  it("runs nothing without commands or without a commit", async () => {
    assert.deepEqual(await check({ setup: [READS] }), { kind: "none" });
    assert.deepEqual(await check({ commands: [READS] }, null), { kind: "none" });
    assert.deepEqual(started, []);
  });

  it("hands a command no credential of the host", async () => {
    const dump = js("dump", `${UNFIXED} console.log(JSON.stringify(process.env)); process.exit(1)`);
    const run = await check({ commands: [dump], maxOutputChars: 100_000 });
    assert.equal(run.kind, "failed");
    assert.ok(run.kind === "failed" && run.output.includes("PATH"));
    assert.ok(run.kind === "failed" && !run.output.includes(PLANTED));
  });

  it("has no result when the job is stopped, whether the command ends or not", async () => {
    for (const stuck of [false, true]) {
      started.length = 0;
      const stop = new AbortController();
      const slow = js("slow", "setInterval(() => {}, 1000)");
      const waiting = check({ commands: [slow] }, undefined, undefined, stop.signal, stuck);
      const poll = setInterval(() => {
        if (started.length > 0) stop.abort();
      }, 50);
      await assert.rejects(waiting, { name: "AbortError" }).finally(() => {
        clearInterval(poll);
      });
    }
  });
});

it("reads the commands from the configuration, and none when verify_checks is off", () => {
  const settings = (fix: Record<string, unknown>) => {
    const commands = [
      { name: "lint", run: ["pnpm", "lint"], timeout: "2m" },
      { name: "test", run: ["pnpm", "test", "--out={report}"], report: "junit" },
    ];
    const setup = [{ name: "install", run: ["pnpm", "install"] }];
    const base = minimal();
    const defaults = {
      ...(base["defaults"] as Record<string, unknown>),
      checks: { commands, setup, failure_log_limit: "4KB" },
      fix,
    };
    const config = parseConfig({ ...base, defaults });
    const [repo] = Object.values(config.repos);
    assert.ok(repo !== undefined);
    const ref = { forgeId: repo.forge, slug: repo.slug, id: "1" };
    for (const other of [
      { ...ref, forgeId: "other" },
      { ...ref, slug: "octo-org/unlisted" },
    ]) {
      assert.throws(() => fixChecksFor(config, other), /not configured on this forge/u);
    }
    return fixChecksFor(config, ref);
  };
  const on = settings({});
  assert.deepEqual(on.commands, [
    { name: "lint", run: ["pnpm", "lint"], timeoutMs: 120_000 },
    ...[
      {
        name: "test",
        run: ["pnpm", "test", "--out={report}"],
        timeoutMs: 900_000,
        report: "junit",
      },
    ],
  ]);
  assert.deepEqual(
    on.setup.map(({ name }) => name),
    ["install"],
  );
  assert.equal(on.maxOutputChars, 4_096);
  assert.equal(on.recheckMs, 1_800_000);
  assert.equal(on.knownFailures, "push");
  assert.deepEqual(settings({ verify_checks: false }).commands, []);
});

it("wants the place of the report and its format together", () => {
  const errors = (command: Record<string, unknown>) => {
    const base = minimal();
    const checks = { commands: [{ name: "test", ...command }] };
    const defaults = { ...(base["defaults"] as Record<string, unknown>), checks };
    return () => parseConfig({ ...base, defaults });
  };
  assert.doesNotThrow(errors({ run: ["node", "{report}"], report: "jest-json" }));
  for (const command of [
    { run: ["node", "--test"], report: "junit" },
    { run: ["node", "{report}"] },
    { run: ["{report}"], report: "junit" },
  ]) {
    assert.throws(errors(command), /belong together/u);
  }
});
