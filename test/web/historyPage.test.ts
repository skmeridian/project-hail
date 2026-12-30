import assert from "node:assert/strict";
import { it } from "node:test";

import { SITE_REFUSALS } from "../../src/util/siteRefusal.js";
import { pastChanges, undoOf } from "../../src/web/changeHistory.js";
import type { KeptRow, Seen } from "../../src/web/changeHistory.js";
import type { ChangeEntry } from "../../src/web/changeMessage.js";
import { historyPage } from "../../src/web/historyPage.js";
import type { SiteFacts } from "../../src/web/wire.js";
import type { StatusSnapshot } from "../../src/core/statusSnapshot.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const EMPTY = { total: 0, shown: 0, counts: {}, entries: [] } as const;
const NONE: StatusSnapshot = {
  ...{ schema: 1, readAt: NOW, everySeconds: 60, health: null },
  worker: { state: "running", lastSign: NOW },
  ...{ pullRequests: EMPTY, issues: EMPTY },
};
const MINUTE = 60_000;
const PATH = "build.attempts";
const ENTRY: ChangeEntry = { repo: null, path: PATH, value: 3, until: null };
const factsWith = (source: "website" | "file"): SiteFacts => ({
  ...{ revision: 1, state: "on", people: [], agents: [], max: {}, loosen: [], results: [] },
  settings: [
    {
      ...{ repo: null, path: PATH, value: 3, source, by: null, at: null, until: null },
      ...{ covers: false, beaten: false },
    },
  ],
});
/** A change asked for so many minutes ago. */
function row(minutes: number, more: Partial<KeptRow> = {}, entry = ENTRY, seen?: Seen): KeptRow {
  const at = new Date(NOW.getTime() - minutes * MINUTE);
  const id = `123e4567-e89b-42d3-a456-${String(minutes).padStart(12, "0")}`;
  const message = {
    ...{ schema: 1, site: "https://status.example.invalid", id, account: "100" },
    ...{ at: at.toISOString(), revision: 1, set: [entry] },
  };
  return {
    ...{ id, account: "100", at, raw: JSON.stringify(message), reason: null, settledAt: null },
    ...{ state: "applied", before: JSON.stringify([seen ?? BEFORE]) },
    ...more,
  };
}
const BEFORE: Seen = { value: 2, until: null, own: false };
const pageOf = (...rows: KeptRow[]): string =>
  historyPage(pastChanges(rows), { facts: factsWith("website"), snapshot: NONE }, { now: NOW });

it("says what became of each change", () => {
  const day = 24 * 60;
  const cases: readonly (readonly [KeptRow, RegExp])[] = [
    [row(59, { state: "waiting" }), /It waits for Hail\./u],
    [row(60, { state: "waiting" }), /did not fetch it within an hour/u],
    [row(day - 1, { state: "received" }), /is checking it/u],
    [row(day, { state: "received" }), /has not said what became of it/u],
    [row(5, { settledAt: NOW }), /Hail took it over <time/u],
    [row(5, { state: "refused" }), /turned it down\./u],
    [row(5, { state: "refused", reason: "a new one" }), /turned it down\./u],
  ];
  for (const [one, words] of cases) assert.match(pageOf(one), words);
  const reasons = SITE_REFUSALS.map((reason) => pageOf(row(5, { state: "refused", reason })));
  for (const page of reasons) assert.match(page, /turned it down: [a-zH]/u);
  assert.equal(new Set(reasons).size, SITE_REFUSALS.length);
  assert.match(pageOf(), /Nothing yet/u);
});

it("leaves out what it cannot read, and escapes the rest", () => {
  const order = row(5).raw.replace(
    /"set":.*$/u,
    '"order":[{"repo":"bad slug","kind":"issue","number":1,"seen":null,"to":null}]}',
  );
  assert.deepEqual(pastChanges([row(5, { raw: "not json" }), row(6, { raw: order })]), []);
  const hostile = pageOf(row(5, {}, { ...ENTRY, path: "build.order.top", value: "<script>" }));
  assert.doesNotMatch(hostile, /<script>/u);
  assert.match(hostile, /&lt;script&gt;/u);
});

it("takes back only the newest change that counts, to what was there before", () => {
  const undo = (facts: SiteFacts, ...rows: KeptRow[]) => {
    const changes = pastChanges(rows);
    return changes.map((change) => undoOf(change, changes, { facts, snapshot: NONE }, NOW));
  };
  const own = factsWith("website");
  const toFile = { repo: null, path: PATH, remove: true, until: null };
  assert.deepEqual(undo(own, row(5)), [toFile]);
  // Not the older one, not another setting's, and none that Hail did not take over.
  assert.deepEqual(undo(own, row(9), row(5)), [toFile, null]);
  assert.deepEqual(undo(own, row(5, { state: "refused" }), row(9)), [null, toFile]);
  assert.deepEqual(undo(own, row(5, {}, { ...ENTRY, repo: "octo-org/widgets" })), [null]);
  // There is nothing of the website any more.
  assert.deepEqual(undo(factsWith("file"), row(5)), [null]);

  const seen = (until: string | null): Seen => ({ value: 1, until, own: true });
  const ahead = "2031-03-05T12:00:00.000Z";
  for (const until of [null, ahead])
    assert.deepEqual(undo(own, row(5, {}, ENTRY, seen(until))), [
      { repo: null, path: PATH, value: 1, until },
    ]);
  assert.deepEqual(undo(own, row(5, {}, ENTRY, seen("2031-03-04T11:00:00.000Z"))), [toFile]);
  // Going back to the file can be taken back as well.
  const removed = row(5, {}, { repo: null, path: PATH, remove: true, until: null }, seen(null));
  assert.deepEqual(undo(factsWith("file"), removed), [
    { repo: null, path: PATH, value: 1, until: null },
  ]);
});
