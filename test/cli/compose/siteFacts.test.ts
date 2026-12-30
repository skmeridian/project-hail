import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseConfig } from "../../../src/config/parse.js";
import { siteFactsOf } from "../../../src/cli/compose/siteFacts.js";
import type { SiteTreeRead } from "../../../src/core/siteTree.js";
import { SITE_REFUSALS } from "../../../src/util/siteRefusal.js";
import { wrongFact } from "../../../src/web/wire.js";
import { minimal } from "../../config/fixtures.js";

const NOW = new Date("2031-02-03T04:05:06.000Z");
const readers = [{ accounts: ["1001"], repos: "all" }] as const;
const ID = "123e4567-e89b-42d3-a456-426614174000";

describe("website settings facts", () => {
  it("shows sources and only repository settings that differ from all", () => {
    const raw = minimal({
      website: {
        changes: {
          enabled: true,
          accounts: ["1001"],
          max: { "build.attempts": 10 },
          loosen: ["build.enabled"],
          models: { helper: ["allowed-model"] },
        },
        push: {
          url: "https://status.example.invalid",
          readers: [{ accounts: ["1001"], repos: "all" }],
        },
      },
    });
    raw["defaults"] = { ...(raw["defaults"] as Record<string, unknown>), build: { attempts: 5 } };
    raw["repos"] = { "octo-org/widgets": { build: { attempts: 7 } }, "octo-org/gadgets": {} };
    const tree: SiteTreeRead = {
      state: "tree",
      tree: {
        revision: 4,
        changes: [
          {
            id: ID,
            repo: "octo-org/widgets",
            path: "build.attempts",
            value: 6,
            by: "1001",
            at: NOW.toISOString(),
            until: null,
          },
        ],
      },
    };
    const facts = siteFactsOf({
      readers,
      raw,
      file: parseConfig(raw),
      tree,
      rows: [{ id: ID, state: "applied", reason: null, received_at: NOW, settled_at: NOW }],
      now: NOW,
    });
    assert.equal(facts.revision, 4);
    assert.deepEqual(facts.people, [
      { account: "1001", repositories: ["octo-org/gadgets", "octo-org/widgets"] },
    ]);
    assert.equal(
      facts.settings.find(
        ({ repo, path }) => repo === "octo-org/widgets" && path === "build.attempts",
      )?.value,
      6,
    );
    assert.equal(
      facts.settings.some(
        ({ repo, path }) => repo === "octo-org/gadgets" && path === "build.attempts",
      ),
      false,
    );
    assert.equal(
      facts.settings.find(({ repo, path }) => repo === null && path === "build.attempts")?.source,
      "file",
    );
    assert.equal(facts.results[0]?.state, "applied");
    assert.equal(wrongFact(facts), null, "the website takes it");
  });

  it("tells the reason of each refusal, and of a word it does not know nothing", () => {
    const raw = minimal({ website: { changes: { enabled: true } } });
    const rows = [...SITE_REFUSALS, "a word of another version"].map((reason, index) => ({
      id: ID.replace(/000$/u, String(index).padStart(3, "0")),
      ...{ state: "refused" as const, reason, received_at: NOW, settled_at: NOW },
    }));
    const facts = siteFactsOf({
      readers,
      ...{ raw, file: parseConfig(raw), tree: { state: "none" }, rows, now: NOW },
    });
    assert.deepEqual(
      facts.results.map(({ reason }) => reason),
      [...SITE_REFUSALS, null],
    );
    assert.equal(wrongFact(facts), null);
  });

  it("holds nothing of the file but the settings of the list, names of agents and models", () => {
    const raw = minimal({ website: { changes: { enabled: true } } });
    const file = parseConfig(raw);
    const textsOf = (value: unknown): string[] =>
      typeof value === "string"
        ? [value]
        : typeof value === "object" && value !== null
          ? Object.values(value).flatMap(textsOf)
          : [];
    const facts = siteFactsOf({ raw, file, readers, tree: { state: "none" }, rows: [], now: NOW });
    const own = new Set(textsOf({ ...facts, agents: [] }));
    const secret = textsOf([file.agents, file.forges, file.website]);
    assert.ok(secret.length > 5);
    const models = new Set(facts.agents.flatMap((agent) => agent.models));
    assert.deepEqual(
      secret.filter((text) => text.length > 4 && own.has(text) && !models.has(text)),
      [],
    );
  });

  it("names the field that the website would not take", () => {
    const raw = minimal({ website: { changes: { enabled: true } } });
    const facts = siteFactsOf({
      readers,
      ...{ raw, file: parseConfig(raw), tree: { state: "none" }, rows: [], now: NOW },
    });
    assert.equal(wrongFact({ ...facts, agents: [{ name: "a b", models: [] }] }), "agents.0.name");
    assert.equal(wrongFact({ ...facts, max: { "a key of mine": 1 } }), "max");
  });

  it("refuses unreadable trees, falls back to file values and omits settings when too large", () => {
    const raw = minimal({
      website: {
        changes: { enabled: true, accounts: ["1001"] },
        push: {
          url: "https://status.example.invalid",
          readers: [{ accounts: ["1001"], repos: "all" }],
        },
      },
    });
    const file = parseConfig(raw);
    const refused = siteFactsOf({
      raw,
      file,
      readers,
      tree: { state: "unreadable" },
      rows: [],
      now: NOW,
    });
    assert.equal(refused.state, "refused");
    assert.ok(refused.settings.every(({ source }) => source !== "website"));
    const largeRaw = minimal({
      website: {
        changes: { enabled: true, accounts: ["1001"] },
        push: {
          url: "https://status.example.invalid",
          readers: [{ accounts: ["1001"], repos: "all" }],
        },
      },
      repos: Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [
          `octo-org/widgets-${String(index)}`,
          {
            build: {
              enabled: true,
              attempts: 1,
              corrections: 1,
              max_replans: 1,
              order: { top: `marked-${String(index)}-${"x".repeat(70)}` },
            },
          },
        ]),
      ),
    });
    const largeFile = parseConfig(largeRaw);
    const many = siteFactsOf({
      readers,
      raw: largeRaw,
      file: largeFile,
      tree: { state: "none" },
      rows: [],
      now: NOW,
    });
    assert.equal(many.state, "too-large");
    assert.deepEqual(
      [many.settings.length, many.agents.length, Object.keys(many.max).length, many.loosen.length],
      [0, 0, 0, 0],
    );
  });
});
