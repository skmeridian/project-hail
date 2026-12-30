import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { judgeSiteMessage } from "../../../src/cli/compose/siteMessage.js";
import type { SiteMessageFacts, SiteRights } from "../../../src/cli/compose/siteMessage.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { SiteTreeRead } from "../../../src/core/siteTree.js";
import type { ChangeEntry, ChangeMessage, OrderEntry } from "../../../src/web/changeMessage.js";
import { minimal } from "../../config/fixtures.js";

const NOW = new Date("2031-01-02T12:00:00.000Z");
const ID = "00000000-0000-4000-8000-000000000001";
const WIDGETS = "octo-org/widgets";
const GADGETS = "octo-org/gadgets";
const PAST = "2031-01-02T11:00:00.000Z";
const LATER = "2031-01-03T12:00:00.000Z";

const attempts = (value: unknown, repo: string | null = WIDGETS): ChangeEntry => ({
  ...{ repo, path: "build.attempts", value, until: null },
});
const message = (set: readonly ChangeEntry[], patch: Partial<ChangeMessage> = {}): ChangeMessage =>
  ({
    ...{ schema: 1, site: "https://site.example", id: ID, account: "1001" },
    ...{ at: NOW.toISOString(), revision: 0, set },
    ...patch,
  }) as ChangeMessage;
const stored = (revision: number, ...changes: [value: number, until: string | null][]) => ({
  state: "tree" as const,
  tree: {
    revision,
    changes: changes.map(([value, until]) => ({
      ...{ repo: WIDGETS, path: "build.attempts", value, until },
      ...{ by: "2002", at: PAST },
    })),
  },
});
const both = (level: "admin" | "maintain" | "write" | "unread"): SiteRights =>
  new Map([WIDGETS, GADGETS, "octo-org/off"].map((slug) => [slug, level]));

function facts(patch: Partial<SiteMessageFacts> = {}, changes: object = {}): SiteMessageFacts {
  const raw = minimal({
    repos: {
      [WIDGETS]: { mode: "shadow" },
      [GADGETS]: { mode: "shadow" },
      "octo-org/off": { mode: "off" },
    },
    website: { changes: { enabled: true, accounts: ["1001"], ...changes } },
  });
  const tree: SiteTreeRead = { state: "none" };
  return {
    raw,
    file: parseConfig(raw),
    tree,
    rowId: ID,
    now: NOW,
    rights: both("admin"),
    ...patch,
  };
}
const reason = (ruling: ReturnType<typeof judgeSiteMessage>): unknown =>
  ruling !== "wait" && "refuse" in ruling ? ruling.refuse : ruling;

describe("what becomes of a change from the website", () => {
  it("puts it on the list with the person and the time", () => {
    assert.deepEqual(judgeSiteMessage(message([attempts(1)]), facts()), {
      apply: [
        {
          ...{ id: ID, repo: WIDGETS, path: "build.attempts", value: 1, until: null },
          ...{ by: "1001", at: NOW.toISOString() },
        },
      ],
    });
  });

  it("tells a stranger nothing but that, whatever else is wrong", () => {
    const wrong = message([attempts("x", "octo-org/secret")], { account: "9", revision: 7 });
    const odd = facts({ tree: { state: "unreadable" }, rights: new Map() });
    assert.equal(reason(judgeSiteMessage(wrong, odd)), "not-allowed");
  });

  it("names each thing that is wrong", () => {
    const one = [attempts(1)];
    const say = (told: ChangeMessage, known = facts()) => reason(judgeSiteMessage(told, known));
    assert.equal(say(message(one), facts({ rowId: "other" })), "shape");
    assert.equal(say(message(one), facts({}, { enabled: false })), "off");
    assert.equal(say(message(one), facts({ tree: { state: "unreadable" } })), "unreadable");
    assert.equal(say(message(one), facts({ tree: stored(1) })), "changed-meanwhile");
    assert.equal(say(message([attempts(1, "octo-org/secret")])), "repository");
    assert.equal(say(message([{ ...attempts(1), until: NOW.toISOString() }])), "value");
    assert.equal(say(message([attempts(1), attempts(2)])), "twice");
    assert.equal(say(message([{ ...attempts("x"), path: "merge.mode" }])), "path");
    assert.equal(say(message([attempts("many")])), "value");
    assert.equal(say(message([attempts(9)])), "limit");
  });

  it("follows all of it or nothing", () => {
    const set = [attempts(1), attempts(9, GADGETS)];
    assert.equal(reason(judgeSiteMessage(message(set), facts())), "limit");
  });

  it("asks for the rights first, only where they matter, and waits where nobody can say", () => {
    const rule = (repo: string | null, rights: SiteRights) =>
      reason(judgeSiteMessage(message([attempts(1, repo)]), facts({ rights })));
    assert.deepEqual(rule(WIDGETS, new Map()), { ask: [WIDGETS] });
    assert.deepEqual(rule(null, new Map()), { ask: [WIDGETS, GADGETS] });
    assert.equal(rule(WIDGETS, both("unread")), "wait");
    assert.equal(rule(WIDGETS, both("write")), "no-rights");
    assert.equal(rule(null, both("maintain")), "no-rights");
    assert.equal(rule(null, new Map([...both("unread"), [GADGETS, "write"]])), "no-rights");
    assert.equal(typeof rule(WIDGETS, both("maintain")), "object");
    assert.equal(typeof rule(null, both("admin")), "object");
  });

  it("replaces, takes out, and leaves behind what has ended", () => {
    const back: ChangeEntry = {
      ...{ repo: WIDGETS, path: "build.attempts" },
      remove: true,
      until: null,
    };
    const next = (entry: ChangeEntry, tree: SiteTreeRead) =>
      judgeSiteMessage(message([entry], { revision: 4 }), facts({ tree }));
    const applied = next(attempts(1), stored(4, [2, null]));
    assert.ok(applied !== "wait" && "apply" in applied);
    assert.deepEqual(
      applied.apply.map(({ value }) => value),
      [1],
    );
    assert.deepEqual(next(back, stored(4, [1, null])), { apply: [] });
    assert.equal(reason(next(back, stored(4))), "nothing");
    assert.equal(reason(next(back, stored(4, [1, PAST]))), "nothing");
    assert.equal(reason(next(attempts(1), stored(4, [1, null]))), "nothing");
    assert.equal(typeof reason(next(attempts(1), stored(4, [1, LATER]))), "object");
  });
});

describe("what becomes of a new order of issues", () => {
  const next = { kind: "next", position: null } as const;
  const move = (patch: Partial<OrderEntry> = {}): OrderEntry => ({
    ...{ repo: WIDGETS, kind: "issue", number: 12, seen: null, to: next },
    ...patch,
  });
  const order = (entries: readonly OrderEntry[], patch: object = {}): ChangeMessage => ({
    ...{ schema: 1, site: "https://site.example", id: ID, account: "1001" },
    ...{ at: NOW.toISOString(), revision: 7, order: entries },
    ...patch,
  });
  const about = (entries: readonly OrderEntry[], patch: Partial<SiteMessageFacts> = {}) =>
    reason(judgeSiteMessage(order(entries), facts(patch)));

  it("moves them for a maintainer, whatever became of the settings meanwhile", () => {
    const patch = { rights: both("maintain"), tree: { state: "unreadable" } as const };
    assert.deepEqual(about([move()], patch), { order: [move()] });
  });

  it("refuses strangers, too few rights, unknown repositories, doubles and what changes nothing", () => {
    const stranger = order([move()], { account: "3003" });
    assert.equal(reason(judgeSiteMessage(stranger, facts())), "not-allowed");
    assert.equal(about([move()], { rights: both("write") }), "no-rights");
    assert.equal(about([move({ repo: "octo-org/else" })]), "repository");
    assert.equal(about([move(), move({ to: null, seen: next })]), "twice");
    assert.equal(about([move({ seen: next })]), "nothing");
    const two = [move(), move({ kind: "pull-request" })];
    assert.deepEqual(about(two), { order: two }, "an issue and a pull request are two");
  });

  it("asks for the rights in each repository, and waits while one is unread", () => {
    const entries = [move(), move({ repo: GADGETS })];
    assert.deepEqual(about(entries, { rights: new Map([[WIDGETS, "admin"]]) }), {
      ask: [GADGETS],
    });
    assert.equal(about(entries, { rights: both("unread") }), "wait");
  });
});
