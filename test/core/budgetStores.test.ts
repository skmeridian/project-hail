// The in-memory fakes must pass the same contract suites as the Postgres stores.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PreservedWorkEntry } from "../../src/core/artifacts.js";
import { checkPreservedWork, sha256Hex } from "../../src/core/artifacts.js";
import { FakeArtifactStore } from "../fakes/artifactStore.js";
import { FakeBreakerStore } from "../fakes/breakerStore.js";
import { FakeUsageLedger } from "../fakes/usageLedger.js";
import { artifactStoreContract } from "./artifactStore.contract.js";
import { breakerStoreContract, CONTRACT_NOW } from "./breakerStore.contract.js";
import { usageLedgerContract } from "./usageLedger.contract.js";

usageLedgerContract("fake", () => Promise.resolve(new FakeUsageLedger()));
breakerStoreContract("fake", () => Promise.resolve(new FakeBreakerStore(() => CONTRACT_NOW)));
artifactStoreContract("fake", () => Promise.resolve(new FakeArtifactStore()));

describe("fake stores", () => {
  it("audits breaker opens, replacements and closes like the real store", async () => {
    const store = new FakeBreakerStore(() => CONTRACT_NOW);
    const breaker = {
      scope: "global",
      scopeId: "",
      reason: "manual",
      until: null,
      nextProbeAt: null,
      detail: {},
    } as const;
    await store.open(breaker);
    await store.open(breaker);
    await store.close("global", "", "alice");
    assert.deepEqual(
      store.audit.map((line) => [line.action, line.actor]),
      [
        ["opened", "hail"],
        ["replaced", "hail"],
        ["closed", "alice"],
      ],
    );
  });

  it("reports a damaged patch as absent", async () => {
    const store = new FakeArtifactStore();
    await store.save({
      id: "w1",
      threadKey: "octo-org/widgets#7",
      headSha: "aaa111",
      baseSha: "000aaa",
      runId: "run-1",
      patch: new Uint8Array([1, 2, 3]),
      createdAt: CONTRACT_NOW,
    });
    store.patches.set("w1", new Uint8Array([1, 2, 4]));
    assert.equal(await store.read("w1"), null);
  });
});

describe("sha256Hex", () => {
  it("hashes bytes to lowercase hex", () => {
    assert.equal(
      sha256Hex(new Uint8Array()),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });
});

describe("checkPreservedWork", () => {
  const entry: PreservedWorkEntry = {
    id: "w1",
    threadKey: "octo-org/widgets#7",
    headSha: "aaa111",
    baseSha: "000aaa",
    runId: "run-1",
    bytes: 1000,
    sha256: "00",
    createdAt: CONTRACT_NOW,
    takenAt: null,
    takenBy: null,
  };
  const same = { headSha: "aaa111", descendsFromWorkHead: undefined };
  const cases: [
    string,
    Partial<PreservedWorkEntry>,
    Parameters<typeof checkPreservedWork>[1],
    object,
  ][] = [
    ["the head it was made on", {}, same, { usable: true }],
    [
      "a head that descends from it",
      {},
      { headSha: "bbb222", descendsFromWorkHead: true },
      { usable: true },
    ],
    [
      "a head that does not descend from it",
      {},
      { headSha: "bbb222", descendsFromWorkHead: false },
      { usable: false, reason: "head-moved" },
    ],
    [
      "unknown ancestry",
      {},
      { headSha: "bbb222", descendsFromWorkHead: undefined },
      { usable: false, reason: "head-moved" },
    ],
    [
      "a patch already taken",
      { takenAt: CONTRACT_NOW, takenBy: "run-2" },
      same,
      { usable: false, reason: "taken" },
    ],
    [
      "a patch over the size cap",
      { bytes: 6 * 1024 * 1024 },
      same,
      { usable: false, reason: "too-large" },
    ],
  ];
  for (const [name, over, current, expected] of cases) {
    it(name, () => {
      assert.deepEqual(checkPreservedWork({ ...entry, ...over }, current), expected);
    });
  }

  it("honours a configured size cap", () => {
    assert.deepEqual(checkPreservedWork(entry, same, 999), { usable: false, reason: "too-large" });
    assert.deepEqual(checkPreservedWork(entry, same, 1000), { usable: true });
  });
});
