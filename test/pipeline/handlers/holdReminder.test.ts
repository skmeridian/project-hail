import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HOLD_REMINDER_EFFECT } from "../../../src/pipeline/handlers/holdReminder.js";
import { HOLD_REMINDER } from "../../../src/pipeline/notices.js";
import { BOT, MONA, createHarness } from "./harness.js";

const DAY = 86_400_000;

async function scene() {
  const h = createHarness({ settings: { consent: { mode: "label", label: "bot" } } });
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  const target = { kind: "pr" as const, ...pr.ref };
  const say = async (body: string): Promise<string> => {
    h.clock.advance(60_000);
    const { id } = h.host.addComment(target, MONA, body);
    await h.run(h.jobFor("comment", pr.ref, { commentId: id, authorId: "u-mona" }, id));
    await h.store.supersedeQueued(key, "test");
    return id;
  };
  await h.run(h.jobFor("pr.labeled", pr.ref));
  await h.store.supersedeQueued(key, "test");
  const hold = `comment:${await say("bot:hold")}`;
  const posts = (): string[] =>
    h.host
      .peekComments(target)
      .filter(({ author }) => author.id === BOT.id)
      .map(({ body }) => body);
  const before = posts().length;
  return {
    ...{ h, pr, key, hold, say },
    /** Runs the job of the reminder three days later. @returns its reason. */
    remind: async () => {
      h.clock.advance(3 * DAY);
      await h.store.supersedeQueued(key, "test");
      const job = h.jobFor("run.notice", pr.ref, { notice: HOLD_REMINDER, hold }, hold);
      return (await h.run(job)).job.outcome?.reason;
    },
    /** What the bot posted since the hold. */
    news: () => posts().slice(before),
    recorded: async () => (await h.effects.get(key, HOLD_REMINDER_EFFECT, hold)) !== null,
  };
}

describe("the reminder of a hold", () => {
  it("says once since when and by whom, and how to lift it", async () => {
    const s = await scene();
    assert.equal(await s.remind(), HOLD_REMINDER);
    await s.remind();
    const [text, ...more] = s.news();
    assert.deepEqual(more, []);
    assert.match(text ?? "", /has been on hold since \d{4}-\d\d-\d\d \(`mona`\)/u);
    assert.match(text ?? "", /`bot:unhold`/u);
    assert.equal((await s.h.holds.active(s.key)).length, 1, "the hold stands as before");
  });

  it("is silent about a hold that was lifted, and is not asked for it again", async () => {
    const s = await scene();
    await s.say("bot:unhold");
    const before = s.news().length;
    assert.equal(await s.remind(), "hold-lifted");
    assert.equal(s.news().length, before);
    assert.equal(await s.recorded(), true);
  });

  it("is silent without consent, and may still come after a new opt-in", async () => {
    const s = await scene();
    s.h.host.editPr(s.pr.ref, { labels: [] }, MONA);
    assert.equal(await s.remind(), "no-consent");
    assert.deepEqual(s.news(), []);
    assert.equal(await s.recorded(), false);
  });

  it("is silent on a closed pull request", async () => {
    const s = await scene();
    s.h.host.editPr(s.pr.ref, { state: "closed" });
    assert.equal(await s.remind(), "pr-closed");
    assert.deepEqual(s.news(), []);
  });
});
