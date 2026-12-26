import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Comment, ConsentPolicy, PullRequest } from "../../../src/forge/types.js";
import type { RepoSettings } from "../../../src/pipeline/handlers/deps.js";
import { BOB, BOT, MONA, createHarness } from "./harness.js";
import type { Harness, RunReport } from "./harness.js";

const LABEL: ConsentPolicy = { mode: "label", label: "bot" };
const REVIEWER: ConsentPolicy = { mode: "reviewer" };
const COMMAND: ConsentPolicy = { mode: "command", on: "bot:on", off: "bot:off" };
const BRANCH: ConsentPolicy = { mode: "branch", pattern: "bot/*" };
/** Every kind of consent in which `off` has to be recorded beside the opt-in. */
const RECORDED = [LABEL, REVIEWER, BRANCH];
const MINUTE = 60_000;

interface Scene {
  readonly h: Harness;
  readonly pr: PullRequest;
  readonly key: string;
  readonly target: { readonly kind: "pr" } & PullRequest["ref"];
  /** Writes a comment a minute later, without its event. */
  write(body: string, author?: typeof MONA): Comment;
  /** Runs the event of a comment. */
  hear(comment: Pick<Comment, "id">): Promise<RunReport>;
  say(body: string, author?: typeof MONA): Promise<RunReport>;
  /** Runs an event of the pull request itself and sets aside what it queued. */
  route(kind?: "pr.labeled" | "pr.unlabeled" | "pr.synchronize" | "pr.edited"): Promise<string[]>;
  granted(): Promise<boolean>;
  posts(): string[];
  queued(): Promise<string[]>;
}

async function scene(consent: ConsentPolicy = LABEL, more: Partial<RepoSettings> = {}) {
  const h = createHarness({ settings: { consent, ...more } });
  const pr =
    consent.mode === "label"
      ? h.addOptedInPr()
      : h.host.addPr({ author: { login: "alice", id: "u-alice" }, headBranch: "bot/widget" });
  if (consent.mode === "reviewer") h.host.editPr(pr.ref, { requestedReviewers: [BOT] }, MONA);
  const key = h.threadKey(pr.ref);
  const target = { kind: "pr" as const, ...pr.ref };
  const queued = async (): Promise<string[]> =>
    (await h.store.list({ threadKey: key, states: ["queued"] })).map(({ kind }) => kind);
  const s: Scene = {
    ...{ h, pr, key, target, queued },
    write: (body, author = MONA) => {
      h.clock.advance(MINUTE);
      return h.host.addComment(target, author, body);
    },
    hear: async ({ id }) => {
      await h.store.supersedeQueued(key, "test", ["comment"]);
      return h.run(h.jobFor("comment", pr.ref, { commentId: id, authorId: "u-mona" }, id));
    },
    say: (body, author) => s.hear(s.write(body, author)),
    route: async (kind = "pr.labeled") => {
      h.clock.advance(MINUTE);
      const { queued: jobs } = await h.run(h.jobFor(kind, pr.ref));
      await h.store.supersedeQueued(key, "test");
      return jobs.map((job) => job.kind);
    },
    granted: async () => (await h.deps.readConsent(pr.ref)).granted,
    posts: () =>
      h.host
        .peekComments(target)
        .filter(({ author }) => author.id === BOT.id)
        .map(({ body }) => body),
  };
  if (consent.mode === "command") await s.say("bot:on");
  else await s.route();
  await h.store.supersedeQueued(key, "test");
  assert.equal(await s.granted(), true);
  return s;
}

describe("off by comment", () => {
  it("stops the pull request in every kind of consent, and says so once", async () => {
    for (const consent of [...RECORDED, COMMAND]) {
      const { mode } = consent;
      const s = await scene(consent);
      await s.h.store.enqueue(s.h.jobFor("run.fixer", s.pr.ref, { headSha: s.pr.headSha }));
      const off = s.write("bot:off");
      const report = await s.hear(off);
      assert.equal(report.job.outcome?.reason, "consent-off", mode);
      assert.equal(await s.granted(), false, mode);
      assert.deepEqual(await s.queued(), [], `${mode}: the fix is not run any more`);
      const [text, ...others] = s.posts();
      assert.equal(others.length, 0, mode);
      assert.match(text ?? "", /^Hail is off on this pull request, stopped by `mona`\./u, mode);
      assert.match(text ?? "", /`bot:on`/u, mode);

      // A new commit does not lift it, and the event may come again.
      s.h.host.pushHead(s.pr.ref);
      assert.deepEqual(await s.route("pr.synchronize"), [], mode);
      await s.hear(off);
      assert.equal(await s.granted(), false, mode);
      assert.equal(s.posts().length, 1, mode);
      assert.ok(s.h.host.peekPr(s.pr.ref).labels.includes("bot") || mode !== "label");
    }
  });

  it("names the way back that the kind of consent has", async () => {
    const texts = [
      /take the label `bot` off and set it again/u,
      /take the review request .* away/u,
    ];
    for (const [i, consent] of [LABEL, REVIEWER].entries()) {
      const s = await scene(consent);
      await s.say("bot:off");
      assert.match(s.posts()[0] ?? "", texts[i] ?? /never/u);
    }
  });

  it("starts afresh with on, at a commit whose author of on never saw it", async () => {
    for (const consent of [...RECORDED, COMMAND]) {
      const s = await scene(consent);
      await s.say("bot:off");
      s.h.host.pushHead(s.pr.ref);
      await s.route("pr.synchronize");
      const report = await s.say("bot:on");
      assert.equal(await s.granted(), true, consent.mode);
      assert.deepEqual(
        report.queued.map(({ kind }) => kind),
        ["run.internal-review"],
        consent.mode,
      );
    }
  });

  it("is lifted by the label set again, and by a request that was seen gone", async () => {
    const byLabel = await scene(LABEL);
    await byLabel.say("bot:off");
    assert.deepEqual(await byLabel.route("pr.edited"), [], "the old label starts nothing");
    byLabel.h.host.editPr(byLabel.pr.ref, { labels: [] }, MONA);
    byLabel.h.clock.advance(MINUTE);
    byLabel.h.host.editPr(byLabel.pr.ref, { labels: ["bot"] }, MONA);
    assert.deepEqual(await byLabel.route(), ["run.internal-review"]);

    const byRequest = await scene(REVIEWER);
    await byRequest.say("bot:off");
    byRequest.h.host.editPr(byRequest.pr.ref, { requestedReviewers: [] }, MONA);
    await byRequest.route("pr.edited");
    byRequest.h.host.editPr(byRequest.pr.ref, { requestedReviewers: [BOT] }, MONA);
    assert.deepEqual(await byRequest.route("pr.edited"), ["run.internal-review"]);
  });

  it("goes by the order of the comments when their events come the other way round", async () => {
    for (const consent of [...RECORDED, COMMAND]) {
      const over = await scene(consent);
      const early = over.write("bot:off");
      const late = over.write("bot:on");
      await over.hear(late);
      await over.hear(early);
      assert.equal(await over.granted(), true, `${consent.mode}: the on is newer`);
      assert.deepEqual(over.posts(), [], consent.mode);

      const stands = await scene(consent);
      const on = stands.write("bot:on");
      const off = stands.write("bot:off");
      await stands.hear(off);
      await stands.hear(on);
      assert.equal(await stands.granted(), false, `${consent.mode}: the off is newer`);
    }
  });

  it("lets the off win when both were written in the same second", async () => {
    for (const consent of RECORDED) {
      const s = await scene(consent);
      const on = s.write("bot:on");
      const off = s.h.host.addComment(s.target, MONA, "bot:off");
      assert.equal(on.createdAt, off.createdAt);
      await s.hear(on);
      await s.hear(off);
      assert.equal(await s.granted(), false, consent.mode);
    }
  });

  it("counts an edit into off from the edit, and an edit into on not at all", async () => {
    for (const edited of ["ignore", "trusted-editor"] as const) {
      const base = createHarness().settings;
      assert.ok(base);
      const s = await scene(LABEL, { authz: { ...base.authz, edited } });
      const comment = s.write("Looks good.");
      await s.say("bot:on");
      s.h.clock.advance(MINUTE);
      s.h.host.editComment(s.target, comment.id, { body: "bot:off" });
      await s.hear(comment);
      assert.equal(await s.granted(), false, edited);
      s.h.clock.advance(MINUTE);
      s.h.host.editComment(s.target, comment.id, { body: "bot:on" });
      await s.hear(comment);
      assert.equal(await s.granted(), false, "an old comment starts nothing");
    }
  });

  it("does not listen to an account that may not stop Hail", async () => {
    for (const consent of [...RECORDED, COMMAND]) {
      const s = await scene(consent);
      const report = await s.say("bot:off", BOB);
      assert.notEqual(report.job.outcome?.reason, "consent-off");
      assert.equal(await s.granted(), true, consent.mode);
    }
  });

  it("counts when the role of its author cannot be read, after a second try, and says why", async () => {
    const base = createHarness().settings;
    assert.ok(base);
    const { sources } = base.authz;
    const authz = {
      ...base.authz,
      sources: {
        ...{ ...sources, users: { contributor: [], maintainer: [], operator: [] } },
        forgePermission: {
          ...({ admin: "maintainer", maintain: "maintainer", write: "none" } as const),
          ...({ triage: "none", read: "none", none: "none" } as const),
        },
      },
    };
    const s = await scene(LABEL, { authz });
    s.h.permissions.failTransiently();
    const off = s.write("bot:off", BOB);
    assert.equal((await s.hear(off)).result, "retry");
    assert.equal(await s.granted(), true);
    s.h.clock.advance(60 * MINUTE);
    const claimed = await s.h.store.list({ threadKey: s.key, states: ["queued"] });
    assert.equal(claimed.length, 1, "the same job is tried again");
    await s.h.run(
      s.h.jobFor("comment", s.pr.ref, { commentId: off.id, authorId: "u-mona" }, off.id),
    );
    assert.equal(await s.granted(), false);
    assert.match(s.posts()[0] ?? "", /could not read whether this account may do that/u);
  });

  it("is recorded without an answer when the label was taken off just before", async () => {
    const s = await scene();
    s.h.host.editPr(s.pr.ref, { labels: [] }, MONA);
    await s.route("pr.unlabeled");
    await s.say("bot:off");
    assert.deepEqual(s.posts(), []);
    assert.equal((await s.h.holds.active(s.key)).length, 1);
    // The label set again is a newer opt-in.
    s.h.clock.advance(MINUTE);
    s.h.host.editPr(s.pr.ref, { labels: ["bot"] }, MONA);
    assert.deepEqual(await s.route(), ["run.internal-review"]);
    assert.deepEqual(await s.h.holds.active(s.key), []);
  });

  it("grants nothing while the stops cannot be read", async () => {
    const s = await scene();
    s.h.holds.active = () => Promise.reject(new Error("no store"));
    const { granted, reason } = await s.h.deps.readConsent(s.pr.ref);
    assert.deepEqual([granted, reason], [false, "unreadable"]);
  });

  it("stops first and answers later when the comment cannot be posted", async () => {
    const s = await scene();
    s.h.host.fail("comments.post", "transient", { times: 1 });
    const report = await s.say("bot:off");
    assert.equal(report.result, "done");
    assert.equal(await s.granted(), false);
    assert.deepEqual(s.posts(), []);
    const [again] = await s.h.store.list({ threadKey: s.key, states: ["queued"] });
    assert.equal(again?.kind, "comment");
  });
});
