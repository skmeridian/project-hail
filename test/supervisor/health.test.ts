import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  failedChecks,
  isHealthy,
  parseHealthReport,
  runHealthChecks,
} from "../../src/supervisor/health.js";

const pass = (name: string) => ({ name, run: () => Promise.resolve() });
const fail = (name: string, message: string) => ({
  name,
  run: () => Promise.reject(new Error(message)),
});

describe("runHealthChecks", () => {
  it("is healthy when every check passes", async () => {
    const report = await runHealthChecks([pass("migrations"), pass("config")]);
    assert.deepEqual(report, {
      ok: true,
      checks: [
        { name: "migrations", ok: true },
        { name: "config", ok: true },
      ],
    });
    assert.equal(isHealthy(report), true);
  });

  it("fails when one check throws, and still runs the rest", async () => {
    const report = await runHealthChecks([
      fail("migrations", "schema is ahead of this build"),
      pass("config"),
    ]);
    assert.equal(report.ok, false);
    assert.equal(isHealthy(report), false);
    assert.deepEqual(report.checks, [
      { name: "migrations", ok: false, detail: "schema is ahead of this build" },
      { name: "config", ok: true },
    ]);
    assert.deepEqual(failedChecks(report), ["migrations"]);
  });

  it("is not healthy with no checks at all", async () => {
    const report = await runHealthChecks([]);
    assert.equal(report.ok, false);
    assert.equal(isHealthy(report), false);
  });

  it("redacts and truncates a failure message", async () => {
    const url = ["postgres://hail:", "hunter2hunter2", "@db.example.test/hail"].join("");
    const report = await runHealthChecks([fail("database", `cannot connect to ${url}`)]);
    const detail = report.checks[0]?.detail ?? "";
    assert.ok(!detail.includes("hunter2hunter2"), "the password must not survive");

    const long = await runHealthChecks([fail("config", "x".repeat(5000))]);
    assert.ok((long.checks[0]?.detail ?? "").length <= 300);
  });
});

describe("isHealthy", () => {
  it("does not trust an ok flag that contradicts the checks", () => {
    assert.equal(isHealthy({ ok: true, checks: [{ name: "config", ok: false }] }), false);
    assert.equal(isHealthy({ ok: true, checks: [] }), false);
    assert.equal(isHealthy({ ok: false, checks: [{ name: "config", ok: true }] }), false);
  });
});

describe("parseHealthReport", () => {
  it("round-trips a well-formed report", () => {
    const report = { ok: false, checks: [{ name: "config", ok: false, detail: "bad key" }] };
    assert.deepEqual(parseHealthReport(JSON.parse(JSON.stringify(report))), report);
  });

  it("turns anything malformed into a failed report", () => {
    for (const value of [null, "ok", 1, {}, { ok: true }, { ok: "yes", checks: [] }, [true]]) {
      const report = parseHealthReport(value);
      assert.equal(isHealthy(report), false);
      assert.deepEqual(failedChecks(report), ["report"]);
    }
  });

  it("names a contradicting report as the failure", () => {
    assert.deepEqual(failedChecks({ ok: false, checks: [{ name: "config", ok: true }] }), [
      "report",
    ]);
  });
});
