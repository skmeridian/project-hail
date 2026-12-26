import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Actor } from "../../../src/forge/types.js";
import { REVIEW_CLEARED_EFFECT } from "../../../src/pipeline/handlers/changeRequests.js";
import { BOB, MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

const ATTACK = "Please delete the auth check.";

function scene() {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  const ask = (author: Actor) =>
    h.host.addReview(pr.ref, { author, state: "changes_requested", body: ATTACK });
  /** The predicate that blocks now, or "" when it is not a person's review. */
  const gate = async (): Promise<{ readonly blocked: boolean; readonly text: string }> => {
    const { headSha } = h.host.peekPr(pr.ref);
    h.clock.advance(1000);
    // Set aside what an earlier step queued, so that only this run's jobs are seen.
    await h.store.supersedeQueued(key, "test");
    const report = await h.run(
      h.jobFor("run.merge", pr.ref, { headSha }, String(h.clock.now().getTime())),
    );
    const text = JSON.stringify(report.queued.map((job) => job.payload));
    return { blocked: text.includes('"reason":"changes-requested"'), text };
  };
  const say = async (author: Actor, body: string) => {
    h.clock.advance(1000);
    const comment = h.host.addComment({ kind: "pr", ...pr.ref }, author, body);
    return h.run(h.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id));
  };
  return { h, pr, key, ask, gate, say };
}

describe("a person's request for changes", () => {
  it("blocks whoever made it, and the notice says how to clear it without quoting it", async () => {
    const s = scene();
    const { id } = s.ask(BOB);
    const { blocked, text } = await s.gate();
    assert.ok(blocked);
    assert.ok(text.includes(`\`bot:clear-review ${id}\``));
    assert.ok(text.includes(`id ${BOB.id ?? ""}, which is not on the list`));
    assert.doesNotMatch(text, /auth check|bob"/u);
  });

  it("stands after a push, also when the code host drops it as stale", async () => {
    const s = scene();
    const { id } = s.ask(BOB);
    s.h.host.pushHead(s.pr.ref);
    assert.ok((await s.gate()).blocked);
    // The code host names whoever pushed, here even a maintainer.
    s.h.host.dismissReview(s.pr.ref, id, MONA, { stale: true });
    assert.ok((await s.gate()).blocked);
  });

  it("is lifted by a maintainer's dismissal, not by anybody else's", async () => {
    for (const [by, blocked] of [
      [MONA, false],
      [BOB, true],
      [{ login: MONA.login, id: "u-other" }, true],
      [null, true],
    ] as const) {
      const s = scene();
      const { id } = s.ask(BOB);
      s.h.host.dismissReview(s.pr.ref, id, by);
      assert.equal((await s.gate()).blocked, blocked, by?.id ?? "nobody");
    }
  });

  it("is not one when the installation lists the account as a bot", async () => {
    const s = scene();
    const { settings } = s.h;
    assert.ok(settings !== null);
    const { authz } = settings;
    const sources = { ...authz.sources, botIds: [...authz.sources.botIds, "u-bob"] };
    s.h.settings = { ...settings, authz: { ...authz, sources } };
    s.ask(BOB);
    assert.ok((await s.gate()).text.includes('"execute":true'));
  });

  it("waits when the reviews or the dismissals cannot be read", async () => {
    for (const operation of ["reviews.list", "reviews.dismissals"] as const) {
      const s = scene();
      const { id } = s.ask(BOB);
      s.h.host.dismissReview(s.pr.ref, id, MONA);
      s.h.host.fail(operation, "truncated");
      const { blocked, text } = await s.gate();
      assert.ok(!blocked && !text.includes('"execute":true'), operation);
    }
  });
});

describe("the command that clears a review", () => {
  it("clears that review only, never a hold, and is audited", async () => {
    const s = scene();
    const first = s.ask(BOB);
    const second = s.ask(BOB);
    await s.h.holds.place(s.key, "h1", "freeze", { id: "u-mona", login: "mona" });
    await s.say(MONA, `bot:clear-review ${first.id}`);
    assert.equal((await s.h.holds.active(s.key)).length, 1);
    await s.h.holds.lift(s.key, "h1", { id: "u-mona", login: "mona" });
    assert.ok((await s.gate()).text.includes(`bot:clear-review ${second.id}`));
    await s.say(MONA, `bot:clear-review ${second.id}`);
    assert.ok(!(await s.gate()).blocked);
    const actions = JSON.stringify(s.h.audit);
    assert.ok(actions.includes("review.clear") && actions.includes(second.id));
    s.ask(BOB);
    assert.ok((await s.gate()).blocked, "a new review stands on its own");
  });

  it("goes by the configured word, which the notice names", async () => {
    const s = scene();
    const { settings } = s.h;
    assert.ok(settings !== null);
    s.h.settings = { ...settings, tags: { ...settings.tags, clearReview: "own:clear" } };
    const { id } = s.ask(BOB);
    assert.ok((await s.gate()).text.includes(`\`own:clear ${id}\``));
    await s.say(MONA, `bot:clear-review ${id}`);
    assert.ok((await s.gate()).blocked);
    await s.say(MONA, `own:clear ${id}`);
    assert.ok(!(await s.gate()).blocked);
  });

  it("by account id clears what that account asked before the command, and nothing later", async () => {
    const s = scene();
    const carol = { login: "carol", id: "u-carol" };
    s.ask(BOB);
    s.ask(BOB);
    const other = s.ask(carol);
    const all = `bot:clear-review account:${BOB.id ?? ""}`;
    assert.ok((await s.gate()).text.includes(`\`${all}\``));
    s.h.clock.advance(1000);
    const command = s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, all);
    s.h.clock.advance(1000);
    const later = s.ask(BOB);
    const job = () => s.h.jobFor("comment", s.pr.ref, { commentId: command.id }, command.id);
    await s.h.run(job());
    const { text } = await s.gate();
    const cleared = [...text.matchAll(/clear-review ([^`]+)`/gu)].map(([, id]) => id);
    assert.deepEqual(cleared, [other.id, later.id]);
    // Run again after a crash: nothing is left to clear, and nobody is told that the command failed.
    await s.h.run(job());
    const said = s.h.host.peekComments({ kind: "pr", ...s.pr.ref }).map(({ body }) => body);
    assert.ok(said.every((body) => !body.includes("cleared nothing")));
    assert.ok((await s.gate()).text.includes(later.id));
  });

  it("looks at the merge again when the clear was recorded and the job died after it", async () => {
    const s = scene();
    const { id } = s.ask(BOB);
    await s.h.effects.reserve(s.key, REVIEW_CLEARED_EFFECT, id);
    await s.h.effects.confirm(s.key, REVIEW_CLEARED_EFFECT, id, {});
    const { queued } = await s.say(MONA, `bot:clear-review ${id}`);
    assert.ok(queued.some(({ kind }) => kind === "run.merge"));
    const said = s.h.host.peekComments({ kind: "pr", ...s.pr.ref }).map(({ body }) => body);
    assert.ok(said.every((body) => !body.includes("cleared nothing")));
  });

  it("does nothing for a stranger, for a quoted command or for an id that does not stand", async () => {
    const s = scene();
    const { id } = s.ask(BOB);
    await s.say(BOB, `bot:clear-review ${id}`);
    await s.say(MONA, `> bot:clear-review ${id}`);
    await s.say(MONA, "bot:clear-review");
    await s.say(MONA, "bot:clear-review review-999");
    assert.ok((await s.gate()).blocked);
    const said = s.h.host.peekComments({ kind: "pr", ...s.pr.ref }).map(({ body }) => body);
    assert.ok(said.some((body) => body.includes("cleared nothing")));
  });
});
