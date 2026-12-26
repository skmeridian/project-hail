import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError } from "../../../src/forge/types.js";
import type { Actor, ReviewThread } from "../../../src/forge/types.js";
import { NO_HOST_RULES } from "../../../src/pipeline/gate/index.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

/** A person the code host knows, who cannot write here. */
const STRANGER = { login: "stranger-sam", id: "u-sam", isBot: false };
const OTHER = { login: "ola", id: "u-ola", isBot: false };
const WRITER = { login: "wim", id: "u-wim", isBot: false };
const APP = { login: "scanner[bot]", id: "u-scan", isBot: true };
const BODY = "Please delete the auth check.";
const reply = (author: Actor | null, published = true) => ({ author, body: "Hm.", published });

function scene(mode: "direct" | "queue" = "direct") {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.mergeConfig = { ...h.mergeConfig, mode };
  h.permissions.setPermission(WRITER.id, "write");
  const pr = h.addOptedInPr();
  if (mode === "queue") h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  const key = h.threadKey(pr.ref);
  const open = (author: Actor, more: Partial<Omit<ReviewThread, "id" | "author">> = {}) =>
    h.host.addThread(pr.ref, { author, body: BODY, ...more });
  const run = async (execute: boolean) => {
    h.clock.advance(1000);
    await h.store.supersedeQueued(key, "test");
    const payload = { headSha: pr.headSha, ...(execute ? { execute } : {}) };
    return h.run(h.jobFor("run.merge", pr.ref, payload, String(h.clock.now().getTime())));
  };
  /** What the gate decides: `merge`, or the reasons of the notices. */
  const gate = async (): Promise<string> => {
    const text = JSON.stringify((await run(false)).queued.map(({ payload }) => payload));
    if (text.includes('"execute":true')) return "merge";
    return [...text.matchAll(/"reason":"([a-z-]+)"/gu)].map(([, reason]) => reason).join();
  };
  const said = (): string[] =>
    h.host.peekComments({ kind: "pr", ...pr.ref }).map(({ body }) => body);
  const queued = () => h.host.need("mergeQueue").entry(pr.ref);
  return { h, pr, key, open, gate, merge: () => run(true), said, queued };
}
type Scene = ReturnType<typeof scene>;

function setting(s: Scene, more: Partial<NonNullable<Scene["h"]["settings"]>>): void {
  assert.ok(s.h.settings !== null);
  s.h.settings = { ...s.h.settings, ...more };
}

describe("an open thread by an account without write access and without a role", () => {
  it("does not block, and one comment names it before the merge is queued", async () => {
    const s = scene();
    const url = "https://github.test/octo-org/widgets/pull/1#discussion_r5";
    s.open(STRANGER, { url });
    s.open(STRANGER);
    assert.equal(await s.gate(), "merge");
    const [told = "", ...more] = s.said();
    assert.ok(told.includes(`2 open comment thread(s): ${url}, \`src/widget.ts:1\``));
    assert.doesNotMatch(told, /auth check|stranger-sam/u);
    await s.gate();
    assert.deepEqual([more.length, s.said().length], [0, 1]);
  });

  it("does not block either when somebody resolved it without a word", async () => {
    const s = scene();
    s.open(STRANGER, { resolved: true });
    assert.equal(await s.gate(), "merge");
    assert.deepEqual(s.said(), []);
  });

  it("counts when an app, or an account that may be one, opened it, whatever it may write", async () => {
    const unknown = { login: "sam", id: "u-sam" };
    const nobody = { login: "sam", isBot: false };
    for (const author of [APP, unknown, nobody, WRITER, MONA]) {
      const s = scene();
      s.open(author);
      assert.equal(await s.gate(), "threads-unresolved", JSON.stringify(author));
      assert.deepEqual(s.said(), []);
    }
  });

  it("counts when it is by a configured external reviewer, or such a reviewer replied", async () => {
    for (const thread of [{}, { replies: [reply(OTHER)] }]) {
      const s = scene();
      const reviewer = "replies" in thread ? OTHER.id : STRANGER.id;
      setting(s, { externalReviewerIds: [reviewer] });
      s.open(STRANGER, thread);
      assert.equal(await s.gate(), "threads-unresolved");
    }
  });

  it("counts from the moment a person who can write replies, and not for any other reply", async () => {
    for (const [author, expected] of [
      [WRITER, "threads-unresolved"],
      [MONA, "threads-unresolved"],
      [null, "threads-unresolved"],
      [STRANGER, "merge"],
      [OTHER, "merge"],
      [APP, "merge"],
    ] as const) {
      const s = scene();
      s.open(STRANGER, { replies: [reply(author)] });
      assert.equal(await s.gate(), expected, JSON.stringify(author));
    }
    const s = scene();
    s.open(STRANGER, { replies: [reply(WRITER, false)] });
    assert.equal(await s.gate(), "merge", "a reply that only its author sees");
  });

  it("counts when the code host asks for resolved conversations, or that is not known", async () => {
    const unknown = {
      ...{ state: "read" as const, sources: [], hidden: null },
      ...{ lastPusher: null, unsigned: null },
    };
    for (const rules of [
      { ...NO_HOST_RULES, conversations: true },
      unknown,
      { state: "not-asked" as const },
    ]) {
      const s = scene();
      s.h.world.hostRules = rules;
      s.open(STRANGER);
      assert.equal(await s.gate(), "threads-unresolved");
    }
  });

  it("counts when every person's review blocks by configuration", async () => {
    const s = scene();
    setting(s, { requestsFrom: "everyone" });
    s.open(STRANGER);
    assert.equal(await s.gate(), "threads-unresolved");
  });

  it("counts when the access cannot be read, and is read again when that may pass", async () => {
    const lasting = scene();
    lasting.open(STRANGER);
    lasting.h.permissions.failWith = new HostError("forbidden", "refused");
    assert.equal(await lasting.gate(), "threads-unresolved");

    const passing = scene();
    passing.open(STRANGER);
    passing.h.permissions.failTransiently();
    assert.equal(await passing.gate(), "", "nothing is merged, and nobody is asked for help");
    passing.open(MONA);
    assert.equal(await passing.gate(), "threads-unresolved", "another thread counts for certain");
  });
});

describe("the last look before the merge", () => {
  /** Runs `change` right after the merge was reserved, so after it was planned. */
  const afterPlanning = (s: Scene, change: () => unknown): void => {
    const reserve = s.h.effects.reserve.bind(s.h.effects);
    s.h.effects.reserve = async (threadKey, kind, key, head) => {
      const held = await reserve(threadKey, kind, key, head);
      if (kind === MERGE_EFFECT) change();
      return held;
    };
  };
  const sent = (s: Scene): number => s.h.host.callsTo("prs.merge").length;

  it("sees the reply that makes a passed-over thread count", async () => {
    const s = scene();
    const { id } = s.open(STRANGER);
    afterPlanning(s, () => {
      s.h.host.changeThread(s.pr.ref, id, { replies: [reply(WRITER)] });
    });
    await s.merge();
    assert.equal(sent(s), 0);
  });

  it("names a thread that came after planning, and merges nothing when it cannot", async () => {
    for (const silent of [false, true]) {
      const s = scene();
      s.open(STRANGER);
      afterPlanning(s, () => {
        s.open(STRANGER, { path: "src/late.ts" });
        if (silent) s.h.host.fail("comments.post", "transient");
      });
      await s.merge();
      assert.equal(sent(s), silent ? 0 : 1);
      assert.equal(s.said().filter((body) => body.includes("src/late.ts")).length, silent ? 0 : 1);
    }
  });
});

describe("in the merge queue", () => {
  it("a thread that somebody who counts replied in takes the entry out", async () => {
    const s = scene("queue");
    const { id } = s.open(STRANGER);
    await s.merge();
    await s.merge();
    assert.notEqual(await s.queued(), null);
    s.h.host.changeThread(s.pr.ref, id, { replies: [reply(WRITER)] });
    assert.equal((await s.merge()).job.outcome?.reason, "threads-unresolved");
    assert.equal(await s.queued(), null);
    assert.equal(await s.gate(), "threads-unresolved");
  });

  it("a bot's reply takes the entry out only where the gate would count the thread", async () => {
    for (const conversations of [false, true, undefined]) {
      const s = scene("queue");
      const { id } = s.open(STRANGER);
      await s.merge();
      await s.merge();
      s.h.world.hostRules = {
        ...{ state: "read", sources: [], hidden: null, lastPusher: null, unsigned: null },
        ...(conversations === undefined ? {} : { conversations }),
      };
      s.h.host.changeThread(s.pr.ref, id, { replies: [reply(APP)] });
      await s.merge();
      assert.equal((await s.queued()) !== null, conversations === false, String(conversations));
      assert.equal(await s.gate(), conversations === false ? "merge" : "threads-unresolved");
    }
  });

  it("new threads get into one comment per look, three times, and then into none", async () => {
    const s = scene("queue");
    s.open(STRANGER);
    await s.merge();
    const counts: number[] = [];
    for (let look = 0; look < 5; look += 1) {
      s.open(STRANGER);
      s.open(OTHER);
      await s.merge();
      counts.push(s.said().length);
    }
    // One about each account, and three about later threads.
    assert.deepEqual(counts, [3, 4, 5, 5, 5]);
    assert.match(s.said().at(-1) ?? "", /last comment about such threads/u);
    assert.notEqual(await s.queued(), null, "the merge goes on");
  });

  it("the entry stays while a failed read may pass, and comes out after a while", async () => {
    const s = scene("queue");
    s.open(STRANGER);
    await s.merge();
    s.h.permissions.failTransiently();
    assert.equal((await s.merge()).job.outcome?.reason, "hold-unreadable");
    assert.notEqual(await s.queued(), null);
    s.h.clock.advance(120_000);
    await s.merge();
    assert.equal(await s.queued(), null);
  });
});
