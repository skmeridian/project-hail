import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dueMail,
  mailFailed,
  mailSent,
  mailText,
  nextMailAt,
  reportArrived,
} from "../../src/web/silence.js";

const START = Date.parse("2031-01-01T00:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const first = reportArrived(null, 60, START);

describe("the mail when reports stop", () => {
  it("is due after 15 minutes, or five intervals when that is longer", () => {
    assert.equal(dueMail(first, START + 15 * MINUTE - 1), null);
    assert.deepEqual(dueMail(first, START + 15 * MINUTE), {
      kind: "silent",
      since: START,
      last: false,
    });
    assert.equal(nextMailAt(reportArrived(null, 400, START)), START + 2_000_000);
  });

  it("does nothing when the clock goes back", () => {
    assert.equal(dueMail(first, START - DAY), null);
  });

  it("comes once a day and seven times at most", () => {
    let state = first;
    let sent = 0;
    for (let now = START; now < START + 30 * DAY; now += 10 * MINUTE) {
      const mail = dueMail(state, now);
      if (mail === null) continue;
      sent += 1;
      assert.equal(mail.kind === "silent" && mail.last, sent === 7);
      state = mailSent(state, mail, now);
      if (sent < 7) assert.equal(nextMailAt(state), now + DAY);
    }
    assert.equal(sent, 7);
    assert.equal(nextMailAt(state), null);
  });

  it("says that reports are back only when it had said that they stopped", () => {
    assert.equal(reportArrived(first, 60, START + DAY).ended, null);
    const told = { ...first, told: 1, notBefore: START + 2 * DAY };
    const back = reportArrived(told, 60, START + DAY);
    assert.deepEqual(dueMail(back, START + DAY), { kind: "back", silentForMs: DAY });
    // The next report comes before the mail left: it is still owed.
    assert.equal(reportArrived(back, 60, START + DAY + MINUTE).ended, DAY);
    const mail = { kind: "back", silentForMs: DAY } as const;
    const done = mailSent(back, mail, START + DAY);
    assert.equal(nextMailAt(done), START + DAY + 15 * MINUTE);
  });

  it("does not count a mail that failed", () => {
    const now = START + 15 * MINUTE;
    const mail = { kind: "silent", since: START, last: false } as const;
    const failed = mailFailed(first, mail, now);
    assert.equal(failed.told, 0);
    assert.equal(nextMailAt(failed), now + 10 * MINUTE);
    const later = reportArrived(first, 60, now);
    assert.equal(mailFailed(later, mail, now), later);
  });

  it("names the length of the silence in words", () => {
    const text = (silentForMs: number) => mailText({ kind: "back", silentForMs }).text;
    assert.match(text(DAY + 61 * MINUTE), /after 1 day, 1 hour, 1 minute of/u);
    assert.match(text(0), /after 1 minute of/u);
    assert.match(text(120 * MINUTE), /after 2 hours of/u);
  });
});
