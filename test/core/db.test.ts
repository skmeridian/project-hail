import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { connectDb, withDbRetry } from "../../src/core/db.js";
import type { DbRetryPolicy } from "../../src/core/db.js";
import { classifyDbError, isUniqueViolation } from "../../src/core/dbErrors.js";
import { orderMigrationNames, readMigrations } from "../../src/core/migrate.js";
import { classifyError, TransientError } from "../../src/core/types.js";

function coded(code: string, message = "boom"): Error {
  return Object.assign(new Error(message), { code });
}

function policy(attempts: number): DbRetryPolicy & { slept: number[] } {
  const slept: number[] = [];
  return {
    attempts,
    delayMs: 250,
    slept,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
  };
}

describe("classifyDbError", () => {
  it("separates never-sent, fate-unknown and everything else by code", () => {
    assert.equal(classifyDbError(coded("ECONNREFUSED")), "unreachable");
    assert.equal(classifyDbError(coded("57P03")), "unreachable");
    assert.equal(classifyDbError(coded("53300")), "unreachable");
    assert.equal(classifyDbError(coded("ECONNRESET")), "ambiguous");
    assert.equal(classifyDbError(coded("EPIPE")), "ambiguous");
    assert.equal(classifyDbError(coded("57P01")), "ambiguous");
    assert.equal(classifyDbError(coded("23505")), "other");
    assert.equal(classifyDbError(coded("42601")), "other");
    assert.equal(classifyDbError(new Error("something else")), "other");
    assert.equal(classifyDbError("ECONNRESET"), "other");
    assert.equal(classifyDbError(null), "other");
  });

  it("falls back to known driver messages only when there is no code", () => {
    assert.equal(
      classifyDbError(new Error("timeout exceeded when trying to connect")),
      "unreachable",
    );
    assert.equal(classifyDbError(new Error("Connection terminated unexpectedly")), "ambiguous");
    // A coded error is never reclassified by its text.
    assert.equal(classifyDbError(coded("23505", "Connection terminated unexpectedly")), "other");
  });

  it("treats an aggregate connect failure as its worst member", () => {
    const refused = new AggregateError([coded("ECONNREFUSED"), coded("ECONNREFUSED")]);
    assert.equal(classifyDbError(refused), "unreachable");
    const mixed = new AggregateError([coded("ECONNREFUSED"), coded("ECONNRESET")]);
    assert.equal(classifyDbError(mixed), "ambiguous");
    assert.equal(
      classifyDbError(new AggregateError([coded("ECONNREFUSED"), coded("42601")])),
      "other",
    );
  });

  it("recognises a unique violation, optionally of one index", () => {
    const err = Object.assign(coded("23505"), { constraint: "job_claimed_thread_key" });
    assert.ok(isUniqueViolation(err));
    assert.ok(isUniqueViolation(err, "job_claimed_thread_key"));
    assert.ok(!isUniqueViolation(err, "job_queued_dedupe_key"));
    assert.ok(!isUniqueViolation(coded("23503")));
    assert.ok(!isUniqueViolation(undefined));
  });
});

describe("withDbRetry", () => {
  it("retries a statement that never reached the server, whatever its replay safety", async () => {
    const p = policy(4);
    const seen: number[] = [];
    const value = await withDbRetry(
      "no-replay",
      (attempt) => {
        seen.push(attempt);
        if (attempt < 3) return Promise.reject(coded("ECONNREFUSED"));
        return Promise.resolve("ok");
      },
      p,
    );
    assert.equal(value, "ok");
    assert.deepEqual(seen, [1, 2, 3]);
    assert.deepEqual(p.slept, [250, 250]);
  });

  it("replays after an ambiguous loss only when the operation is replay-safe", async () => {
    let calls = 0;
    const flaky = (): Promise<string> => {
      calls += 1;
      return calls === 1 ? Promise.reject(coded("ECONNRESET")) : Promise.resolve("ok");
    };
    assert.equal(await withDbRetry("replay-safe", flaky, policy(3)), "ok");
    assert.equal(calls, 2);

    calls = 0;
    await assert.rejects(withDbRetry("no-replay", flaky, policy(3)), (err: unknown) => {
      assert.ok(err instanceof TransientError);
      assert.equal(classifyError(err).retryClass, "transient");
      assert.equal((err.cause as { code?: string }).code, "ECONNRESET");
      return true;
    });
    assert.equal(calls, 1, "a write that may have applied must not be sent again");
  });

  it("never retries an error that is not a connection problem", async () => {
    let calls = 0;
    const violation = coded("23505");
    await assert.rejects(
      withDbRetry(
        "replay-safe",
        () => {
          calls += 1;
          return Promise.reject(violation);
        },
        policy(5),
      ),
      (err: unknown) => err === violation,
    );
    assert.equal(calls, 1);
  });

  it("gives up as a transient error when the outage outlasts the policy", async () => {
    const p = policy(3);
    let calls = 0;
    await assert.rejects(
      withDbRetry(
        "replay-safe",
        () => {
          calls += 1;
          return Promise.reject(coded("ECONNREFUSED"));
        },
        p,
      ),
      TransientError,
    );
    assert.equal(calls, 3);
    assert.equal(p.slept.length, 2);
  });
});

describe("connectDb", () => {
  it("refuses a schema name that is not a plain identifier", () => {
    const connectionString = "postgres://localhost:1/none";
    assert.throws(() => connectDb({ connectionString, schema: "a; DROP" }), /identifier/);
    assert.throws(() => connectDb({ connectionString, schema: "Mixed" }), /identifier/);
  });
});

describe("orderMigrationNames", () => {
  it("orders by number, not by text, with the name as the tie-break", () => {
    assert.deepEqual(
      orderMigrationNames([
        "100_resource.sql",
        "002_thread.sql",
        "10_b.sql",
        "010_a.sql",
        "1_x.sql",
      ]),
      ["1_x.sql", "002_thread.sql", "010_a.sql", "10_b.sql", "100_resource.sql"],
    );
  });

  it("refuses malformed and duplicate names", () => {
    assert.throws(() => orderMigrationNames(["queue.sql"]), /invalid migration file name/);
    assert.throws(() => orderMigrationNames(["001_Queue.sql"]), /invalid migration file name/);
    assert.throws(() => orderMigrationNames(["001 queue.sql"]), /invalid migration file name/);
    assert.throws(() => orderMigrationNames(["001_a.sql", "001_a.sql"]), /duplicate/);
  });

  it("reads the shipped migrations in order and ignores other files", async () => {
    const shipped = await readMigrations();
    assert.ok(shipped.some((migration) => migration.name === "001_queue.sql"));
    assert.ok(
      shipped.every((migration) => migration.name.endsWith(".sql") && migration.sql !== ""),
    );
    assert.deepEqual(
      shipped.map((migration) => migration.name),
      orderMigrationNames(shipped.map((migration) => migration.name)),
    );
  });
});
