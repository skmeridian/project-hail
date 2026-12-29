import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assign } from "../../../src/runners/assignment.js";
import {
  createRunnerRegistry,
  enforcementTable,
  trustedRepoConfigTable,
} from "../../../src/runners/registry.js";
import type { InProcessRunner } from "../../../src/runners/types.js";
import { exampleSpec } from "../spec/example.js";

const direct: InProcessRunner = {
  family: "in-process",
  id: "local-model",
  profiles: { "read-only": "tool-policy" },
  authModes: ["api-key"],
  defaults: {},
  local: true,
  run: () => Promise.resolve({ finalMessage: "" }),
  classify: () => ({ class: "failed" }),
};

describe("trustedRepoConfigTable", () => {
  // An adapter that reads configuration from the checkout in one of its modes only.
  const example = exampleSpec;
  const subscription = { ...example.auth.subscription, requires_trusted_repo_config: true };
  const spec = { ...example, auth: { ...example.auth, subscription } };
  const registry = createRunnerRegistry([
    { id: "open-sub", spec },
    { id: "open-key", spec },
    { id: "open-unknown", spec },
    { id: "reviewer", adapter: "claude-code" },
  ]);
  const modes: Record<string, "subscription" | "api-key"> = {
    "open-sub": "subscription",
    "open-key": "api-key",
    reviewer: "subscription",
  };
  const table = trustedRepoConfigTable(registry, (id) => modes[id]);

  it("flags the mode that reads the checkout, and an unknown mode as if it were", () => {
    assert.deepEqual(table, {
      "open-sub": true,
      "open-key": false,
      "open-unknown": true,
      reviewer: false,
    });
  });

  it("makes assignment refuse that mode for an untrusted pull request", () => {
    const input = {
      assignment: {
        role: "fix",
        profile: "workspace-write" as const,
        runners: ["open-sub"],
        failover: ["open-key"],
      },
      turns: [],
      breakers: [],
      enforcement: enforcementTable(registry, "workspace-write"),
      requiresTrustedRepoConfig: table,
    };
    assert.deepEqual(assign({ ...input, repoConfigTrusted: false }), {
      kind: "run",
      runnerId: "open-key",
      turnOf: "open-key",
      failoverFrom: "open-sub",
      source: "failover",
    });
    assert.deepEqual(assign({ ...input, repoConfigTrusted: true }), {
      kind: "run",
      runnerId: "open-sub",
      turnOf: "open-sub",
    });
  });
});

describe("createRunnerRegistry", () => {
  it("builds runners from bundled adapters, inline specs and ready-made runners", () => {
    const registry = createRunnerRegistry(
      [
        { id: "reviewer", adapter: "claude-code", defaults: { effort: "low" } },
        { id: "fixer", adapter: "codex", enforcement: { "workspace-write": "prompt-only" } },
        { id: "custom", spec: exampleSpec },
      ],
      [direct],
    );
    assert.deepEqual(registry.ids(), ["reviewer", "fixer", "custom", "local-model"]);
    assert.equal(registry.get("reviewer")?.family, "cli");
    assert.equal(registry.get("local-model"), direct);
    assert.equal(registry.get("missing"), undefined);
    assert.equal(registry.get("__proto__"), undefined);
  });

  it("lets two runners share one adapter with different settings", () => {
    const registry = createRunnerRegistry([
      { id: "strong", adapter: "claude-code", defaults: { model: "example-large" } },
      { id: "cheap", adapter: "claude-code", defaults: { model: "example-small" } },
    ]);
    assert.equal(registry.get("strong")?.defaults.model, "example-large");
    assert.equal(registry.get("cheap")?.defaults.model, "example-small");
  });

  it("rejects bad configuration at start-up", () => {
    const cases: [Parameters<typeof createRunnerRegistry>[0], RegExp][] = [
      [[{ id: "a", adapter: "nope" }], /unknown adapter "nope"\. Bundled adapters: claude-code/u],
      [[{ id: "a", adapter: "toString" }], /unknown adapter "toString"/u],
      [[{ id: "a" }], /exactly one of "adapter" and "spec"/u],
      [[{ id: "a", adapter: "codex", spec: exampleSpec }], /exactly one of/u],
      [
        [
          { id: "a", adapter: "codex" },
          { id: "a", adapter: "gemini" },
        ],
        /"a" is configured twice/u,
      ],
      [[{ id: "", adapter: "codex" }], /must not be empty/u],
      [[{ id: "a", spec: { command: "x" } }], /Invalid adapter spec for "a"/u],
    ];
    for (const [config, message] of cases) {
      assert.throws(() => createRunnerRegistry(config), message);
    }
    assert.throws(
      () => createRunnerRegistry([{ id: "local-model", adapter: "codex" }], [direct]),
      /configured twice/u,
    );
  });
});

describe("enforcementTable", () => {
  it("reports what each runner really offers, with overrides applied", () => {
    const registry = createRunnerRegistry(
      [
        { id: "reviewer", adapter: "claude-code" },
        { id: "fixer", adapter: "codex", enforcement: { "workspace-write": "prompt-only" } },
      ],
      [direct],
    );
    assert.deepEqual(enforcementTable(registry, "read-only"), {
      reviewer: "tool-policy",
      fixer: "sandboxed",
      "local-model": "tool-policy",
    });
    assert.deepEqual(enforcementTable(registry, "workspace-write"), {
      // Declared prompt-only until an operator has verified the permission rules and says so.
      reviewer: "prompt-only",
      fixer: "prompt-only",
      "local-model": undefined,
    });
  });
});
