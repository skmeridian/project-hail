import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Queryable } from "../../src/core/db.js";
import { PAUSED_PROGRAMS, readStatusHealth } from "../../src/core/statusHealth.js";
import { bundledAdapterNames } from "../../src/runners/adapters/index.js";

const AT = new Date("2026-12-29T12:00:00.000Z");
const answers = (breakers: object[], jobs: object[], config: object[]): Queryable => ({
  query: <R extends object>(sql: string) => {
    const rows = sql.includes("breaker") ? breakers : sql.includes("FROM job") ? jobs : config;
    return Promise.resolve({ rows: rows as R[], rowCount: rows.length });
  },
});
const paused = (scope_id: string, reason: string, scope = "runner") => ({
  ...{ scope, scope_id, reason, until: null },
});

describe("how Hail is doing", () => {
  it("says a pause in Hail's own words and never the name of an agent", async () => {
    const programs = new Map([["my-agent", "codex" as const]]);
    const rows = [
      paused("my-agent", "usage-exhausted"),
      paused("secret-name", "auth"),
      paused("my-agent", "constructor"),
      paused("", "budget", "global"),
    ];
    const { pauses } = await readStatusHealth(answers(rows, [], []), programs);
    assert.deepEqual(pauses, [
      { program: "codex", reason: "allowance", until: null },
      { program: "other", reason: "sign-in", until: null },
      { program: "codex", reason: "other", until: null },
      { program: "all", reason: "allowance", until: null },
    ]);
  });

  it("takes only an unset key and false for 'not stopped', as the merge does", async () => {
    const stopped = async (config: object[]) =>
      (await readStatusHealth(answers([], [], config), new Map())).mergingStopped;
    assert.equal(await stopped([]), false);
    assert.equal(await stopped([{ value: false }]), false);
    assert.equal(await stopped([{ value: true }]), true);
    assert.equal(await stopped([{ value: "odd" }]), true);
  });

  it("names the oldest due job from a closed list", async () => {
    const oldest = async (kind: string) =>
      (await readStatusHealth(answers([], [{ kind, since: AT }], []), new Map())).oldestDue;
    assert.deepEqual(await oldest("run.fixer"), { job: "run.fixer", since: AT });
    assert.deepEqual(await oldest("run.notice"), { job: "run.notice", since: AT });
    assert.deepEqual(await oldest("text of a stranger"), { job: "event", since: AT });
    assert.equal((await readStatusHealth(answers([], [], []), new Map())).oldestDue, null);
  });

  it("knows every adapter that comes with Hail", () => {
    const known = PAUSED_PROGRAMS.filter((name) => name !== "other" && name !== "all");
    assert.deepEqual([...known].sort(), bundledAdapterNames().sort());
  });
});
