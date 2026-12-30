import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatJanitorReport } from "../../src/core/janitorReport.js";
import type { JanitorReport } from "../../src/core/janitorRun.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";

const noDb = { query: () => assert.fail("a bad rule must not reach the database") };

describe("retention rules", () => {
  it("only ever targets rows that are final", () => {
    const rules = retentionRules(DEFAULT_RETENTION_DAYS);
    const where = (table: string) => rules.find((rule) => rule.table === table)?.where;
    assert.equal(where("job"), "state IN ('done', 'failed')");
    assert.equal(where("resource"), "state = 'released'");
    assert.equal(where("agent_run"), "finished_at IS NOT NULL");
    assert.deepEqual(
      rules.find((rule) => rule.table === "event_arrival"),
      {
        table: "event_arrival",
        timeColumn: "looked_at",
        keepDays: DEFAULT_RETENTION_DAYS.delivery,
      },
    );
    const processed = rules.find((rule) => rule.table === "processed_event");
    assert.deepEqual(processed, {
      table: "processed_event",
      timeColumn: "recorded_at",
      pullRequest: "not-open",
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

  it("shows an operator which table was not cleaned up, and why", () => {
    const disk = { acceptAgentJobs: true, reason: null, freeBytes: 0, usedBytes: 0 };
    const report = {
      ...{ host: "worker-a", dryRun: false, items: [], warnings: [], bytes: 0, summary: "" },
      ...{ diskBefore: disk, diskAfter: null },
    } as unknown as JanitorReport;
    const lines = formatJanitorReport(report, [
      { table: "job", rows: 2, status: "done" },
      { table: "effect", rows: 0, status: "failed", code: "42703" },
      { table: "resource", rows: 0, status: "skipped", code: "42P01" },
    ]).split("\n");
    assert.deepEqual(
      lines.filter((line) => line.includes("database:")),
      [
        "  database: deleted 2 rows from job",
        "  database: effect FAILED (42703)",
        "  database: resource skipped, the table does not exist (42P01)",
      ],
    );
  });
});
