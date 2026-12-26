import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ForgePause, ForgePauseStore } from "../../src/core/forgePauses.js";
import { PAUSES_FRESH_MS, PAUSES_WAIT_MS, SharedPauses } from "../../src/forge/sharedPauses.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";

const FORGE = "https://api.github.com";
const MINUTE = 60_000;
const WARNING = "forge.pauses-not-shared.warn";

/** One process over a database whose behaviour the test sets. */
function setup() {
  const clock = new FakeClock();
  const log = new MemoryLogger();
  const written: ForgePause[] = [];
  const db = { reads: 0, answer: (): Promise<ForgePause[]> => Promise.resolve([]) };
  const store: ForgePauseStore = {
    read: () => {
      db.reads += 1;
      return db.answer();
    },
    extend: async (pause) => {
      await db.answer();
      written.push(pause);
    },
  };
  const pauses = new SharedPauses({ clock, log });
  pauses.use(store);
  const tracker = pauses.tracker(FORGE, "account:4000");
  const refuse = (effect: "read" | "write", ms = MINUTE) => {
    const resetAt = new Date(clock.now().getTime() + ms);
    tracker.block({ scope: "secondary", resetAt }, effect, clock.now());
    return tracker.share();
  };
  const blocked = (effect: "read" | "write") => tracker.blocked("core", clock.now(), effect);
  const warnings = () => log.events.filter(({ name }) => name === WARNING).map((e) => e.fields);
  return { clock, db, written, pauses, tracker, refuse, blocked, warnings };
}

const gone = (): Promise<never> => Promise.reject(new TypeError("no route to the database"));
const silent = (): Promise<never> => new Promise(() => undefined);

describe("pauses shared through the database", () => {
  it("reads them once in five seconds, however many requests ask", async () => {
    const s = setup();
    await Promise.all([s.tracker.refresh(), s.tracker.refresh()]);
    s.clock.advance(PAUSES_FRESH_MS - 1);
    await s.tracker.refresh();
    assert.equal(s.db.reads, 1);
    s.clock.advance(1);
    await s.tracker.refresh();
    assert.equal(s.db.reads, 2);
  });

  it("holds back what another process was refused, for that account only", async () => {
    const s = setup();
    const pause = { forge: FORGE, bucket: "core", scope: "primary", leftMs: MINUTE } as const;
    s.db.answer = () => Promise.resolve([{ ...pause, holder: "account:4000" }]);
    await s.tracker.refresh();
    const until = s.clock.now().getTime() + MINUTE;
    assert.equal(s.blocked("read")?.resetAt.getTime(), until);
    assert.equal(s.tracker.blocked("graphql", s.clock.now(), "read"), null);
    const other = s.pauses.tracker(FORGE, "account:4001");
    assert.equal(other.blocked("core", s.clock.now(), "read"), null);
  });

  it("a refused write pauses writes for three minutes at least, a refused read also the reads", async () => {
    const s = setup();
    await s.refuse("write");
    assert.deepEqual(
      s.written.map(({ holder, scope, leftMs }) => [holder, scope, leftMs]),
      [["account:4000", "secondary", 3 * MINUTE]],
    );
    assert.equal(s.blocked("read"), null);
    await s.refuse("read");
    assert.notEqual(s.blocked("read"), null);
    s.clock.advance(MINUTE);
    assert.deepEqual([s.blocked("read"), s.blocked("write")?.scope], [null, "secondary"]);
  });

  it("a database that fails stops nothing, is named once, and gets the pause later", async () => {
    const s = setup();
    s.db.answer = gone;
    await s.refuse("write");
    for (let round = 0; round < 3; round += 1) {
      s.clock.advance(PAUSES_FRESH_MS);
      await s.tracker.refresh();
    }
    assert.deepEqual(s.warnings(), [{ error: "TypeError" }]);
    assert.equal(s.blocked("read"), null);
    assert.notEqual(s.blocked("write"), null, "its own refusal holds");

    s.db.answer = () => Promise.resolve([]);
    s.clock.advance(PAUSES_FRESH_MS);
    await s.tracker.refresh();
    assert.deepEqual(
      s.written.map(({ leftMs }) => leftMs),
      [3 * MINUTE - 4 * PAUSES_FRESH_MS],
    );
    s.db.answer = gone;
    s.clock.advance(PAUSES_FRESH_MS);
    await s.tracker.refresh();
    assert.equal(s.warnings().length, 2, "it worked in between");
  });

  it("a database that does not answer costs one second once, and one query", async () => {
    const s = setup();
    s.db.answer = silent;
    let went = false;
    const first = s.tracker.refresh().then(() => (went = true));
    await new Promise(setImmediate);
    s.clock.advance(PAUSES_WAIT_MS - 1);
    await new Promise(setImmediate);
    assert.equal(went, false);
    s.clock.advance(1);
    await first;
    let later = 0;
    for (let round = 0; round < 3; round += 1) {
      s.clock.advance(PAUSES_FRESH_MS);
      void s.tracker.refresh().then(() => (later += 1));
      void s.refuse("write").then(() => (later += 1));
      await new Promise(setImmediate);
    }
    assert.equal(later, 6, "nobody waits a second time");
    assert.equal(s.db.reads, 1);
    assert.deepEqual(s.warnings(), [{ error: "no answer" }]);
  });
});
