import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { readable } from "../../src/pipeline/types.js";
import {
  PolicyLoadError,
  formatPolicyList,
  loadPolicies,
  reviewLimits,
  riskyChangePredicate,
  riskyChanges,
  toSpecifier,
} from "../../src/policy/index.js";
import type { ModuleImporter } from "../../src/policy/index.js";
import { HEAD, approvalBy, files, firstBlocker, rolesOf, snapshot } from "./fixtures.js";

/** An in-memory importer: specifier to module namespace. Records what was asked for. */
function fakeImporter(modules: Record<string, unknown>): ModuleImporter & { seen: string[] } {
  const seen: string[] = [];
  const importer = (specifier: string): Promise<unknown> => {
    seen.push(specifier);
    return specifier in modules
      ? Promise.resolve(modules[specifier])
      : Promise.reject(new Error("module not found"));
  };
  return Object.assign(importer, { seen });
}

const baseDir = resolve("config-dir");

describe("toSpecifier", () => {
  it("turns paths into file URLs and leaves package names alone", () => {
    assert.equal(toSpecifier("./p.mjs", baseDir), pathToFileURL(resolve(baseDir, "p.mjs")).href);
    assert.equal(
      toSpecifier(resolve("x", "p.mjs"), baseDir),
      pathToFileURL(resolve("x", "p.mjs")).href,
    );
    assert.equal(toSpecifier("hail-policy-acme", baseDir), "hail-policy-acme");
    assert.equal(toSpecifier("@acme/hail-policy", baseDir), "@acme/hail-policy");
  });
});

describe("loadPolicies", () => {
  it("loads definitions and factories in configured order", async () => {
    const importer = fakeImporter({
      "pkg-b": { policy: { name: "b" } },
      "pkg-a": { default: (api: { version: number }) => ({ name: `a${String(api.version)}` }) },
    });
    const loaded = await loadPolicies(["pkg-b", "pkg-a"], { baseDir, importer });
    assert.deepEqual(
      loaded.map((policy) => [policy.name, policy.source]),
      [
        ["b", "pkg-b"],
        ["a1", "pkg-a"],
      ],
    );
    assert.deepEqual(importer.seen, ["pkg-b", "pkg-a"]);
  });

  it("loads nothing when any plugin is broken, and names every problem", async () => {
    const importer = fakeImporter({
      good: { policy: { name: "good" } },
      twin: { policy: { name: "good" } },
      empty: {},
      invalid: { policy: { name: "invalid", gatePredicates: [{ id: "x" }] } },
      throws: {
        policy: () => {
          throw new Error("factory failed");
        },
      },
    });
    await assert.rejects(
      loadPolicies(["good", "twin", "empty", "invalid", "throws", "missing"], {
        baseDir,
        importer,
      }),
      (error) => {
        assert.ok(error instanceof PolicyLoadError);
        const text = error.problems.join("\n");
        assert.match(text, /twin: policy name "good" is already used by good/);
        assert.match(text, /empty: no "policy" export/);
        assert.match(text, /invalid: gatePredicates\[0\]\.onUnreadable must be declared/);
        assert.match(text, /throws: Error: factory failed/);
        assert.match(text, /missing: Error: module not found/);
        return true;
      },
    );
  });
});

describe("example plugins", () => {
  const examples = resolve("examples", "policy");
  const load = () =>
    loadPolicies(["./docs-single-round.mjs", "./dependency-approval.mjs"], { baseDir: examples });

  it("load through the real importer and list their rules", async () => {
    const text = formatPolicyList(await load());
    assert.equal(
      text,
      [
        "docs-single-round  (./docs-single-round.mjs)",
        "  review  docs-single-round/one-round  [tightens review limits]  Changes that touch only documentation get one review round.",
        "dependency-approval  (./dependency-approval.mjs)",
        "  risky   dependency-approval/manifest-changed  [requires: human-approval]  A dependency manifest changed.",
        "  notice  risky-change-unapproved",
        "",
      ].join("\n"),
    );
    assert.equal(formatPolicyList([]), "No policy plugins are loaded.\n");
  });

  it("docs-only changes get one review round; mixed changes keep the configured limit", async () => {
    const policies = await load();
    const s = snapshot();
    const docs = readable(files("docs/guide.md", "README.md"));
    assert.equal(reviewLimits(policies, 4, s, docs).value.maxRounds, 1);
    const mixed = readable(files("docs/guide.md", "src/index.ts"));
    assert.equal(reviewLimits(policies, 4, s, mixed).value.maxRounds, 4);
  });

  it("a manifest change blocks until a human approves the head", async () => {
    const policies = await load();
    const s = snapshot();
    assert.deepEqual(riskyChanges(policies, s, readable(files("src/index.ts"))).value, []);
    const hits = riskyChanges(policies, s, readable(files("services/api/package.json"))).value;
    const gate = [
      riskyChangePredicate(hits, { ids: ["u-hail-bot[bot]"], logins: ["hail-bot[bot]"] }),
    ];
    assert.equal(firstBlocker(gate, s), "risky-change-approved:risky-change-unapproved");
    const approved = snapshot({
      approval: readable({ state: "approved", approvers: [approvalBy("bob", HEAD)] }),
      approverRoles: readable(rolesOf(["bob"])),
    });
    assert.equal(firstBlocker(gate, approved), null);
  });
});

describe("formatPolicyList", () => {
  it("shows gate predicates with their failure behaviour", () => {
    const text = formatPolicyList([
      {
        name: "p",
        source: "pkg",
        definition: {
          name: "p",
          gatePredicates: [
            {
              id: "g",
              description: "Gate rule.",
              inputs: [],
              onUnreadable: "wait",
              onFail: { route: "run.update-branch" },
              recheckAtMerge: true,
              check: () => "pass",
            },
          ],
          skipRules: [
            { id: "s", description: "Skip rule.", stage: "external-review", skip: () => false },
          ],
        },
      },
    ]);
    assert.match(
      text,
      /gate {4}p\/g {2}\[on fail: route run\.update-branch, unreadable: wait, recheck at merge\] {2}Gate rule\./,
    );
    assert.match(text, /skip {4}p\/s {2}\[stage: external-review\] {2}Skip rule\./);
  });
});
