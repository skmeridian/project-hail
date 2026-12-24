import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { operatorName, recordDecision, recordOperatorChange } from "../../src/authz/audit.js";
import type { Decision } from "../../src/authz/types.js";
import { MemoryAuditStore } from "../fakes/authzStores.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";

import { REPO, alice, mallory } from "./support.js";

const CONTEXT = { actor: mallory, repo: REPO, pr: 7, threadKey: "octo-org/widgets#7" };
const DENIED: Decision = {
  allowed: false,
  action: "command.fix",
  role: "none",
  reason: "role-too-low",
};
const ALLOWED: Decision = { allowed: true, action: "command.fix", role: "maintainer" };

function deps(): { log: MemoryLogger; audit: MemoryAuditStore; clock: FakeClock } {
  const clock = new FakeClock();
  return { log: new MemoryLogger(), audit: new MemoryAuditStore(() => clock.now()), clock };
}

describe("recordDecision", () => {
  it("logs authz.denied and appends a denied row with the reason code", async () => {
    const d = deps();
    assert.equal(await recordDecision(d, DENIED, CONTEXT), true);
    assert.deepEqual(d.log.events, [
      {
        name: "authz.denied",
        fields: {
          actor: "mallory",
          actor_id: "u-666",
          role: "none",
          action: "command.fix",
          forge: "main",
          repo: "octo-org/widgets",
          pr: 7,
          thread_key: "octo-org/widgets#7",
          reason: "role-too-low",
        },
      },
    ]);
    const [row] = await d.audit.list();
    assert.equal(row?.outcome, "denied");
    assert.equal(row?.reason, "role-too-low");
    assert.equal(row?.actorKind, "forge");
    assert.equal(row?.actorId, "u-666");
    assert.deepEqual(row?.repo, REPO);
  });

  it("logs authz.allowed and appends an allowed row", async () => {
    const d = deps();
    await recordDecision(d, ALLOWED, { ...CONTEXT, actor: alice });
    assert.deepEqual(d.log.names(), ["authz.allowed"]);
    assert.equal(d.log.events[0]?.fields["reason"], undefined);
    const rows = await d.audit.list({ outcome: "allowed" });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.role, "maintainer");
  });

  it("records nothing for an ordinary comment", async () => {
    const d = deps();
    const ordinary: Decision = { ...DENIED, reason: "not-a-command" };
    assert.equal(await recordDecision(d, ordinary, CONTEXT), false);
    assert.deepEqual(d.log.names(), []);
    assert.deepEqual(await d.audit.list(), []);
  });

  it("throws when the row cannot be written, so an unaudited action does not proceed", async () => {
    const d = deps();
    d.audit.failWith = new Error("database unreachable");
    await assert.rejects(recordDecision(d, ALLOWED, CONTEXT), /database unreachable/u);
  });
});

describe("operator changes", () => {
  it("names the operator from the setting, then the OS user, then unknown", () => {
    assert.equal(operatorName("dana", "svc"), "dana");
    assert.equal(operatorName("  dana\r\n", "svc"), "dana");
    assert.equal(operatorName("", "svc"), "os:svc");
    assert.equal(operatorName(undefined, "svc"), "os:svc");
    assert.equal(operatorName(" \t", null), "unknown");
    assert.equal(operatorName("d\u0000a\u001bna", null), "dana");
    assert.equal(operatorName("x".repeat(500), null).length, 100);
  });

  it("writes who changed what, from what, to what, and keeps values out of the log", async () => {
    const d = deps();
    await recordOperatorChange(d, {
      operator: "dana",
      action: "runtime-config.set",
      oldValue: { dryRun: false },
      newValue: { dryRun: true },
    });
    const [row] = await d.audit.list({ actor: "dana" });
    assert.equal(row?.outcome, "changed");
    assert.equal(row?.actorKind, "operator");
    assert.deepEqual(row?.oldValue, { dryRun: false });
    assert.deepEqual(row?.newValue, { dryRun: true });
    assert.deepEqual(d.log.events, [
      { name: "audit.changed", fields: { actor: "dana", action: "runtime-config.set" } },
    ]);
  });

  it("does not log a change whose audit row failed", async () => {
    const d = deps();
    d.audit.failWith = new Error("database unreachable");
    await assert.rejects(
      recordOperatorChange(d, { operator: "dana", action: "x.y", oldValue: null, newValue: 1 }),
    );
    assert.deepEqual(d.log.names(), []);
  });

  it("prunes by age only", async () => {
    const d = deps();
    await recordDecision(d, DENIED, CONTEXT);
    d.clock.advance(10_000);
    await recordDecision(d, ALLOWED, CONTEXT);
    assert.equal(await d.audit.prune(new Date(d.clock.now().getTime() - 5_000), 10), 1);
    assert.deepEqual(
      (await d.audit.list()).map((row) => row.outcome),
      ["allowed"],
    );
  });
});
