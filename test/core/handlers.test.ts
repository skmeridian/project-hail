import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { claimableKinds, createHandlerRegistry } from "../../src/core/handlers.js";
import type { Handler, JobNeed } from "../../src/core/types.js";

const noop: Handler = () => Promise.resolve({ kind: "done", summary: "ok" });

describe("handler registry", () => {
  it("returns the registered handler and lists its kinds", () => {
    const registry = createHandlerRegistry();
    registry.register("comment", noop);
    assert.equal(registry.get("comment"), noop);
    assert.equal(registry.get("review"), undefined);
    assert.deepEqual(registry.kinds(), ["comment"]);
  });

  it("refuses a second handler for the same kind", () => {
    const registry = createHandlerRegistry();
    registry.register("comment", noop);
    assert.throws(() => {
      registry.register("comment", noop);
    }, /already registered/u);
  });
});

describe("claimableKinds", () => {
  const registry = createHandlerRegistry();
  registry.register("comment", noop);
  registry.register("run.merge", noop);
  registry.register("run.update-branch", noop);
  registry.register("run.fixer", noop);

  it("gives a worker with no capabilities only the short kinds that have a handler", () => {
    assert.deepEqual(claimableKinds(registry, new Set<JobNeed>()), ["comment", "run.merge"]);
  });

  it("adds kinds as capabilities are offered", () => {
    assert.deepEqual(claimableKinds(registry, new Set<JobNeed>(["workspace"])), [
      "comment",
      "run.merge",
      "run.update-branch",
    ]);
    assert.equal(claimableKinds(registry, new Set<JobNeed>(["workspace", "agent"])).length, 4);
  });
});
