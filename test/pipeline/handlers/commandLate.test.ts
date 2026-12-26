// Commands that are handled long after they were written: each case goes
// through a real retry, with something new on the pull request in between.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Actor, Comment, PullRequest } from "../../../src/forge/types.js";
import { APPROVAL_EFFECT } from "../../../src/pipeline/handlers/command.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { BOB, BOT, MONA, createHarness } from "./harness.js";
import type { Harness, RunReport } from "./harness.js";

const TEAM = "octo-org/core";
/** Shorter than the first retry delay, so that what comes next overtakes a command that waits. */
const STEP = 5_000;
/** Bob is a maintainer through a team, so his role can be unreadable; Mona's never is. */
interface Late {
  readonly h: Harness;
  readonly pr: PullRequest;
  readonly key: string;
  /** Some seconds pass, `author` writes `body`, and its job runs once. */
  say(author: Actor, body: string): Promise<{ comment: Comment; report: RunReport }>;
  /** Bob writes `body` while his role cannot be read: the job waits for its retry. */
  sayUnread(body: string): Promise<{ comment: Comment; retry: () => Promise<RunReport> }>;
  /** Some seconds pass, a commit is pushed, and the router sees it. */
  push(sha?: string): Promise<string>;
  posts(): string[];
}

async function late(): Promise<Late> {
  const h = createHarness();
  const { settings } = h;
  assert.ok(settings !== null);
  const sources = {
    ...settings.authz.sources,
    teams: [{ team: TEAM, role: "maintainer" as const }],
  };
  h.settings = { ...settings, authz: { ...settings.authz, sources, edited: "trusted-editor" } };
  h.permissions.setTeamMember(TEAM, BOB.id ?? "", true);
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  const target = { kind: "pr" as const, ...pr.ref };
  const route = async (kind: "pr.labeled" | "pr.synchronize"): Promise<void> => {
    await h.run(h.jobFor(kind, pr.ref));
    await h.store.supersedeQueued(key, "test", ["run.internal-review", "run.merge"]);
  };
  await route("pr.labeled");
  const say: Late["say"] = async (author, body) => {
    h.clock.advance(STEP);
    const comment = h.host.addComment(target, author, body);
    const payload = { commentId: comment.id };
    return { comment, report: await h.run(h.jobFor("comment", pr.ref, payload, comment.id)) };
  };
  return {
    ...{ h, pr, key, say },
    sayUnread: async (body) => {
      h.permissions.failTransiently();
      const { comment, report } = await say(BOB, body);
      h.permissions.failWith = null;
      assert.equal(report.job.state, "queued", "the command waits for its retry");
      const { kind, threadKey, dedupeKey, payload, availableAt } = report.job;
      return {
        comment,
        retry: () => {
          h.clock.advance(Math.max(0, availableAt.getTime() - h.clock.now().getTime()));
          return h.run({ kind, threadKey, dedupeKey, payload });
        },
      };
    },
    push: async (sha) => {
      h.clock.advance(STEP);
      const head = h.host.pushHead(pr.ref, sha);
      await route("pr.synchronize");
      return head;
    },
    posts: () =>
      h.host
        .peekComments(target)
        .filter((comment) => comment.author.id === BOT.id)
        .map((comment) => comment.body),
  };
}

const approved = (s: Late, head: string): Promise<boolean> =>
  s.h.effects.has(s.key, APPROVAL_EFFECT, `${head}:${BOB.id ?? ""}`);

const raised = async (s: Late): Promise<boolean> =>
  (await s.h.audit.list()).some((row) => row.action === "limit.extend");

describe("a command that is handled late", () => {
  it("approve counts at the retry for the commit it names", async () => {
    const s = await late();
    const { retry } = await s.sayUnread(`bot:approve ${s.pr.headSha}`);
    assert.equal((await retry()).result, "done");
    assert.equal(await approved(s, s.pr.headSha), true);
    assert.deepEqual(s.posts(), []);
  });

  it("approve of a commit that was replaced meanwhile does not count, and is answered once", async () => {
    const s = await late();
    const { retry } = await s.sayUnread(`bot:approve ${s.pr.headSha}`);
    const head = await s.push();
    const report = await retry();
    assert.equal(await approved(s, head), false);
    assert.equal(await approved(s, s.pr.headSha), false);
    assert.deepEqual(report.queued, []);
    const [answer, ...more] = s.posts();
    assert.deepEqual(more, []);
    assert.match(answer ?? "", new RegExp(`was not counted: .*${head.slice(0, 12)}`, "u"));
    await s.say(BOB, `bot:approve ${head.slice(0, 7)}`);
    assert.equal(await approved(s, head), true);
  });

  it("a bare approve gets one answer: look at the commit, then the whole line to copy", async () => {
    const s = await late();
    const { report } = await s.say(BOB, "bot:approve");
    assert.deepEqual(report.queued, []);
    assert.equal(await approved(s, s.pr.headSha), false);
    const { kind, threadKey, payload } = report.job;
    await s.h.run({ kind, threadKey, payload, dedupeKey: "the same comment, polled" });
    const [answer, ...others] = s.posts();
    assert.deepEqual(others, [], "one answer for one comment");
    const line = `bot:approve ${s.pr.headSha.slice(0, 12)}`;
    assert.match(answer ?? "", new RegExp(`Look at that commit first.*\`${line}\``, "u"));
    // The line works as it stands.
    await s.say(BOB, line);
    assert.equal(await approved(s, s.pr.headSha), true);
    // Every comment gets its own answer, with the commit of that moment.
    const head = await s.push();
    await s.say(BOB, "bot:approve");
    assert.match(s.posts().at(-1) ?? "", new RegExp(head.slice(0, 12), "u"));
  });

  it("extend does not count for a push that Hail has not routed yet", async () => {
    const s = await late();
    const { retry } = await s.sayUnread("bot:extend");
    s.h.host.pushHead(s.pr.ref);
    await retry();
    assert.equal(await raised(s), false);
    assert.equal(s.posts().length, 1);
  });

  it("approve without a commit never counts: the branch may have been elsewhere in between", async () => {
    const s = await late();
    const first = s.pr.headSha;
    // Pushed, approved and forced back before Hail looks: nothing that Hail stored has changed.
    s.h.clock.advance(STEP);
    s.h.host.pushHead(s.pr.ref);
    const { retry } = await s.sayUnread("bot:approve");
    s.h.clock.advance(STEP);
    s.h.host.pushHead(s.pr.ref, first);
    await retry();
    assert.equal(await approved(s, first), false);
  });

  it("extend does not count when the commit is back after another one", async () => {
    const s = await late();
    const first = s.pr.headSha;
    await s.push();
    const { retry } = await s.sayUnread("bot:extend");
    await s.push(first);
    await retry();
    assert.equal(await raised(s), false, "it was written about the commit in between");
  });

  it("approve with a commit binds exactly: another commit or too few characters do not count", async () => {
    const s = await late();
    const { headSha } = s.pr;
    const other = (headSha.startsWith("a") ? "b" : "a").repeat(3) + "1".repeat(9);
    for (const named of [other, "1a2b3c", `${headSha.slice(0, 8)}${other}`]) {
      await s.say(BOB, `bot:approve ${named}`);
      assert.equal(await approved(s, headSha), false, named);
    }
    assert.equal(s.posts().length, 3);
    await s.say(BOB, `bot:approve ${headSha.toUpperCase()} looks right`);
    assert.equal(await approved(s, headSha), true);
  });

  it("extend raises no limit for a commit that was pushed after it", async () => {
    const s = await late();
    const { retry } = await s.sayUnread("bot:extend");
    const head = await s.push();
    await retry();
    const changed = (await s.h.audit.list()).filter((row) => row.action === "limit.extend");
    assert.deepEqual(changed, []);
    assert.equal(s.posts().length, 1);
    await s.say(BOB, `bot:extend ${head}`);
    assert.ok((await s.h.audit.list()).some((row) => row.action === "limit.extend"));
  });

  it("unhold lifts the older hold and not the one that was placed while it waited", async () => {
    const s = await late();
    const old = await s.say(MONA, "bot:hold");
    const { retry } = await s.sayUnread("bot:unhold");
    const newer = await s.say(MONA, "bot:hold");
    const report = await retry();
    const ids = (await s.h.holds.active(s.key)).map((hold) => hold.id);
    assert.deepEqual(ids, [`comment:${newer.comment.id}`]);
    assert.notEqual(old.comment.id, newer.comment.id);
    assert.ok(!report.queued.some((job) => job.kind !== "run.merge"), "still held");
    assert.equal(s.posts().filter((body) => body.includes("stays on hold")).length, 1);
    await s.say(BOB, "bot:unhold");
    assert.deepEqual(await s.h.holds.active(s.key), []);
  });

  it("unhold compares when both were written, not when Hail handled them", async () => {
    const s = await late();
    const { comment, retry } = await s.sayUnread("bot:hold");
    // Handled long before the job of the hold, yet written after it: it finds the hold and lifts it.
    await s.say(MONA, "bot:unhold");
    const [hold] = await s.h.holds.history(s.key);
    assert.equal(hold?.saidAt?.toISOString(), new Date(comment.createdAt).toISOString());
    assert.ok(hold.placedAt.getTime() > Date.parse(comment.createdAt));
    await retry();
    assert.deepEqual(await s.h.holds.active(s.key), [], "the late job does not place it again");
  });

  it("a hold whose time nobody knows stays", async () => {
    const s = await late();
    await s.h.holds.place(s.key, "release-freeze", "freeze", { id: "u-mona", login: "mona" });
    await s.say(BOB, "bot:unhold");
    assert.equal((await s.h.holds.active(s.key)).length, 1);
    assert.equal(s.posts().length, 1);
  });

  it("a hold from before times were stored is placed by its comment", async () => {
    const s = await late();
    const { comment } = await s.say(MONA, "Let us wait.");
    const by = { id: "u-mona", login: "mona" };
    await s.h.holds.place(s.key, `comment:${comment.id}`, "held by command", by);
    await s.say(BOB, "bot:unhold");
    assert.deepEqual(await s.h.holds.active(s.key), []);
  });

  it("an edited command counts from its edit", async () => {
    const s = await late();
    const { comment } = await s.say(BOB, "Let me see.");
    await s.say(MONA, "bot:hold");
    await s.push();
    s.h.clock.advance(STEP);
    const target = { kind: "pr" as const, ...s.pr.ref };
    s.h.host.editComment(target, comment.id, { body: "bot:unhold\nbot:extend", editor: BOB });
    await s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: comment.id }, "edited"));
    assert.deepEqual(await s.h.holds.active(s.key), []);
    assert.equal(await raised(s), true);
  });

  it("retry leaves the notice of a newer commit in place", async () => {
    const s = await late();
    const { retry } = await s.sayUnread("bot:retry");
    const head = await s.push();
    await s.h.effects.record(s.key, TERMINAL_NOTICE_EFFECT, head, { kind: "gate-blocked" });
    const report = await retry();
    assert.equal(await s.h.effects.has(s.key, TERMINAL_NOTICE_EFFECT, head), true);
    assert.deepEqual(report.queued, []);
  });

  it("an on that waits does not undo a newer off", async () => {
    const consent = { mode: "command", on: "bot:on", off: "bot:off" } as const;
    const h = createHarness({ settings: { consent } });
    const pr = h.host.addPr({ author: MONA });
    const key = h.threadKey(pr.ref);
    const write = (body: string) => {
      h.clock.advance(STEP);
      const comment = h.host.addComment({ kind: "pr", ...pr.ref }, MONA, body);
      return h.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id);
    };
    const on = write("bot:on");
    Object.assign(h.optIns, { get: () => Promise.reject(new Error("invented store failure")) });
    const first = await h.run(on);
    Reflect.deleteProperty(h.optIns, "get");
    assert.equal(first.job.state, "queued");
    await h.run(write("bot:off"));
    h.clock.advance(10 * 60_000);
    const again = await h.run(on);
    assert.deepEqual(again.queued, []);
    assert.equal(await h.optIns.get(key), null);
    assert.equal((await h.deps.readConsent(pr.ref)).granted, false);
  });

  it("an off that is read late does not undo a newer on", async () => {
    const consent = { mode: "command", on: "bot:on", off: "bot:off" } as const;
    const h = createHarness({ settings: { consent } });
    const pr = h.host.addPr({ author: MONA });
    const write = (body: string) => {
      h.clock.advance(STEP);
      const comment = h.host.addComment({ kind: "pr", ...pr.ref }, MONA, body);
      return h.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id);
    };
    const off = write("bot:off");
    await h.run(write("bot:on"));
    const optIn = await h.optIns.get(h.threadKey(pr.ref));
    assert.notEqual(optIn, null);
    const late = await h.run(off);
    assert.equal(late.job.state, "done");
    assert.deepEqual(await h.optIns.get(h.threadKey(pr.ref)), optIn);
    assert.equal((await h.deps.readConsent(pr.ref)).granted, true);
  });
});
