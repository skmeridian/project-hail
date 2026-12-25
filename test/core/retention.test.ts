import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";

const noDb = { query: () => assert.fail("a bad rule must not reach the database") };

describe("retention rules", () => {
  it("only ever targets rows that are final", () => {
    const rules = retentionRules(DEFAULT_RETENTION_DAYS);
    const where = (table: string) => rules.find((rule) => rule.table === table)?.where;
    assert.equal(where("job"), "state IN ('done', 'failed')");
    assert.equal(where("resource"), "state = 'released'");
    assert.equal(where("agent_run"), "finished_at IS NOT NULL");
    const processed = rules.find((rule) => rule.table === "processed_event");
    assert.deepEqual(processed, {
      table: "processed_event",
      timeColumn: "recorded_at",
      keepDays: DEFAULT_RETENTION_DAYS.processedEvent,
    });
    assert.ok(
      rules.findIndex((rule) => rule.table === "agent_run") <
        rules.findIndex((rule) => rule.table === "job"),
    );
  });

  it("rejects a rule with an unsafe identifier or a nonsensical limit", async () => {
    const bad = [
      { table: "job; DROP TABLE job", timeColumn: "finished_at", keepDays: 1 },
      { table: "job", timeColumn: "finished_at --", keepDays: 1 },
      { table: "job", timeColumn: "finished_at", keepDays: 0 },
      { table: "job", timeColumn: "finished_at", keepDays: Number.NaN },
    ];
    for (const rule of bad) await assert.rejects(runRetention(noDb, [rule]), TypeError);
  });

  it("does nothing for a table whose retention is switched off", async () => {
    const results = await runRetention(noDb, [
      { table: "delivery", timeColumn: "received_at", keepDays: null },
    ]);
    assert.deepEqual(results, [{ table: "delivery", rows: 0, status: "off" }]);
  });
});
