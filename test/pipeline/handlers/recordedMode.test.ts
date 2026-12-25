import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { WriteMode } from "../../../src/forge/writeGuard.js";
import { TERMINAL_NOTICE_EFFECT, noticeJob } from "../../../src/pipeline/handlers/common.js";
import { createHarness } from "./harness.js";
import { everyMoment, turnAfter } from "./modeFlip.js";
import { storeState } from "./parity.js";

// A worker that started when the repository was live keeps that mode. These jobs run in such a
// worker after a newer one recorded a stricter mode.

function setup(own: WriteMode, recorded: WriteMode) {
  const harness = createHarness();
  const pr = harness.addOptedInPr();
  harness.mode = own;
  harness.recorded = recorded;
  const threadKey = harness.threadKey(pr.ref);
  const base = noticeJob(threadKey, {
    kind: "fix-failed",
    reason: "max-rounds",
    head: pr.headSha,
    detail: "The same finding came back three times.",
  });
  return {
    harness,
    run: (suffix = "") => harness.run({ ...base, dedupeKey: `${base.dedupeKey}${suffix}` }),
    posts: () => harness.host.peekComments({ kind: "pr", ...pr.ref }).length,
    would: () => harness.log.events.filter((event) => event.name === "effect.would").length,
    told: () => harness.effects.get(threadKey, TERMINAL_NOTICE_EFFECT, pr.headSha),
  };
}

describe("a job of a worker started live, after the repository was switched", () => {
  it("to shadow: runs as a shadow job, logs what it would have sent and records it as shadow", async () => {
    const old = setup("live", "shadow");
    const report = await old.run();
    assert.equal(report.result, "done", "it is not refused and tried again");
    assert.deepEqual(old.harness.host.writes(), []);
    assert.equal(old.would(), 1);
    assert.equal((await old.told())?.detail?.["shadow"], true);

    const shadow = setup("shadow", "shadow");
    await shadow.run();
    assert.deepEqual(await storeState(old.harness), await storeState(shadow.harness));

    old.harness.recorded = "live";
    await old.run(":again");
    assert.equal(old.posts(), 1, "it is posted for real once the repository is live again");
  });

  it("to off: ends exactly as in a worker that is off, without a write", async () => {
    const old = setup("live", "off");
    const report = await old.run();
    const off = await setup("off", "off").run();
    assert.equal(report.job.state, "done");
    assert.deepEqual(report.job.outcome, off.job.outcome);
    assert.deepEqual(old.harness.host.writes(), []);
    assert.equal(old.would(), 0);
  });

  it("while it runs: posts nothing after the switch, and the next try is a shadow job", async () => {
    const met = await everyMoment(async (reads) => {
      const old = setup("live", "live");
      const record: { mode: WriteMode } = { mode: "live" };
      const mode = turnAfter(record, "live", "shadow", reads);
      Object.defineProperty(old.harness, "recorded", { get: () => record.mode });
      await old.run();
      if (!mode.turned()) return false;
      const sent = old.posts();
      await old.run(":again");
      assert.equal(old.posts(), sent, "nothing is posted after the switch");
      assert.equal((await old.told())?.detail?.["shadow"] === true, sent === 0);
      return true;
    });
    assert.ok(met >= 1, "the switch was never met");
  });
});
