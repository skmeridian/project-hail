import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JsonObject } from "../../../src/core/types.js";
import { HostError } from "../../../src/forge/types.js";
import type { Comment, PullRequest } from "../../../src/forge/types.js";
import type { GateDeps } from "../../../src/pipeline/handlers/gateFacts.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import type { MergeConfig } from "../../../src/pipeline/merge/types.js";
import { BOT as BOT_ACTOR, MONA as MONA_ACTOR, createHarness } from "./harness.js";
import type { HarnessOptions, RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const BOT = { ...BOT_ACTOR, id: "u-bot" };
const MONA = { ...MONA_ACTOR, id: "u-mona" };
const EVE = { login: "eve", id: "u-eve" };
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const BY_COMMAND: HarnessOptions = {
  settings: { consent: { mode: "command", on: "bot:on", off: "bot:off" } },
};

/** Nobody is on a list: every role is asked of the code host. */
const ROLE_FROM_HOST: HarnessOptions = (() => {
  const { settings } = createHarness();
  assert.ok(settings);
  const maintains = { admin: "maintainer", maintain: "maintainer" } as const;
  const rest = { write: "none", triage: "none", read: "none", none: "none" } as const;
  const sources = {
    ...settings.authz.sources,
    ...{ users: { contributor: [], maintainer: [], operator: [] } },
    forgePermission: { ...maintains, ...rest },
  };
  return { settings: { authz: { ...settings.authz, sources } } };
})();

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  readonly target: { readonly kind: "pr" } & PullRequest["ref"];
  /** Runs the gate, or the merge with the gate's pass. What the last run queued for it is set aside. */
  run(execute?: boolean): Promise<RunReport>;
  comment(author: { login: string; id?: string }, body: string): Comment;
  /** Queues the event of a comment as ingest does. */
  event(comment: Pick<Comment, "id" | "createdAt">, more?: JsonObject): Promise<unknown>;
  /** Runs the job of a comment. */
  handle(comment: Pick<Comment, "id">): Promise<RunReport>;
}

function scene(
  options: HarnessOptions = {},
  config: Partial<MergeConfig> = {},
  extra?: (h: StageHarness) => Partial<GateDeps>,
): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" }, ...options }, extra);
  h.mergeConfig = { ...h.mergeConfig, ...config };
  const pr = h.addOptedInPr();
  h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  const key = h.threadKey(pr.ref);
  const target = { kind: "pr" as const, ...pr.ref };
  const eventJob = (id: string, more: JsonObject) =>
    h.jobFor("comment", pr.ref, { commentId: id, ...more }, id);
  h.clock.advance(MINUTE);
  return {
    ...{ h, pr, key, target },
    run: async (execute = false) => {
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      const payload = { headSha: pr.headSha, ...(execute ? { execute } : {}) };
      return h.run(h.jobFor("run.merge", pr.ref, payload, execute ? "execute" : "gate"));
    },
    comment: (author, body) => {
      const made = h.host.addComment(target, author, body);
      h.clock.advance(SECOND);
      return made;
    },
    event: ({ id, createdAt }, more = {}) =>
      h.store.enqueue(eventJob(id, { editVersion: createdAt, authorId: MONA.id, ...more })),
    handle: async ({ id }) => {
      await h.store.supersedeQueued(key, "test", ["comment"]);
      return h.run(eventJob(id, { authorId: MONA.id }));
    },
  };
}

const kinds = (jobs: readonly Job[]): string[] => jobs.map(({ kind }) => kind).sort();
const reason = ({ job }: RunReport): string | undefined => job.outcome?.reason;
const merged = (s: Scene): number => s.h.host.callsTo("prs.merge").length;

describe("comments that nobody handled yet, at the gate", () => {
  it("waits for a command whose event got lost, queues its job, and goes on once that ran", async () => {
    for (const text of ["bot:retry", "bot:unhold", "bot:review", "bot:fix"]) {
      const s = scene();
      const comment = s.comment(MONA, text);
      const report = await s.run();
      assert.equal(reason(report), "new-comments", text);
      assert.deepEqual(kinds(report.queued), ["comment", "run.merge"], text);
      const job = report.queued.find(({ kind }) => kind === "comment");
      assert.equal(job?.dedupeKey, `${s.key}:comment:${comment.id}`, "the key of its event");
      const again = report.queued.find(({ kind }) => kind === "run.merge")?.availableAt;
      assert.equal(again?.getTime(), s.h.clock.now().getTime() + 10 * SECOND);
      // The late event joins the job that is queued already.
      await s.event(comment);
      const queued = await s.h.store.list({ threadKey: s.key, states: ["queued"] });
      assert.equal(queued.filter(({ kind }) => kind === "comment").length, 1);

      await s.handle(comment);
      await s.h.store.supersedeQueued(s.key, "test");
      assert.equal(reason(await s.run()), "gate-pass", text);
    }
  });

  it("queues the job of an off, which ends consent under the label, too", async () => {
    const s = scene();
    const off = s.comment(MONA, "bot:off");
    const report = await s.run();
    assert.equal(reason(report), "new-comments");
    assert.deepEqual(kinds(report.queued), ["comment", "run.merge"]);
    await s.handle(off);
    assert.equal(reason(await s.run()), "no-consent");
  });

  it("does not wait for an off that a later on answered", async () => {
    const s = scene();
    s.comment(MONA, "bot:off");
    await s.handle(s.comment(MONA, "bot:on"));
    await s.h.store.supersedeQueued(s.key, "test");
    assert.equal(reason(await s.run()), "gate-pass");
  });

  it("knows a role that comes from the account's permission on the code host alone", async () => {
    for (const [permission, expected] of [
      ["admin", "new-comments"],
      ["read", "gate-pass"],
    ] as const) {
      const s = scene(ROLE_FROM_HOST);
      s.h.permissions.setPermission(EVE.id, permission);
      s.comment(EVE, "bot:off");
      assert.equal(reason(await s.run()), expected, permission);
    }
  });

  it("does not wait for text that is no command, or not a command of its author", async () => {
    const s = scene();
    s.comment(EVE, "bot:off");
    s.comment(EVE, "bot:retry");
    s.comment(MONA, "> bot:off");
    s.comment(MONA, "I would not use bot:off here.");
    s.comment(BOT, "bot:off");
    s.comment(MONA, "Thank you!");
    const report = await s.run();
    assert.equal(reason(report), "gate-pass");
    assert.deepEqual(kinds(report.queued), ["run.merge"]);
  });

  it("waits for a queued event, but not when it has just read what the event is about", async () => {
    const s = scene();
    const read = s.comment(EVE, "Nice.");
    await s.event(read, { authorId: EVE.id });
    assert.equal(reason(await s.run()), "gate-pass", "the comment was read");

    await s.event({ id: "9999", createdAt: read.createdAt });
    const waiting = await s.run();
    assert.equal(reason(waiting), "new-comments", "this one the list may lack");
    assert.deepEqual(
      waiting.queued.filter(({ kind }) => kind === "run.notice"),
      [],
      "no notice",
    );
    await s.h.store.supersedeQueued(s.key, "test", ["comment"]);
    assert.equal(reason(await s.run()), "gate-pass");

    await s.event({ id: "9998", createdAt: read.createdAt }, { authorId: BOT.id });
    assert.equal(reason(await s.run()), "gate-pass", "Hail's own write says nothing new");
  });

  it("lets a stream of events hold a merge for ten minutes only, and a command for longer", async () => {
    const s = scene();
    const event = { id: "9999", createdAt: s.h.clock.now().toISOString() };
    await s.event(event);
    assert.equal(reason(await s.run()), "new-comments");
    s.h.clock.advance(9 * MINUTE);
    assert.equal(reason(await s.run()), "new-comments");
    s.h.clock.advance(2 * MINUTE);
    assert.equal(reason(await s.run()), "gate-pass");
    const comment = s.comment(MONA, "bot:retry");
    assert.equal(reason(await s.run()), "new-comments", "a command that counts still holds it");

    // Once nothing is left the time starts afresh.
    await s.handle(comment);
    await s.h.store.supersedeQueued(s.key, "test");
    assert.equal(reason(await s.run()), "gate-pass");
    await s.event(event);
    assert.equal(reason(await s.run()), "new-comments");
  });

  it("tells people when a command stays unhandled for an hour", async () => {
    const s = scene();
    s.comment(MONA, "bot:retry");
    await s.run();
    s.h.clock.advance(61 * MINUTE);
    const notices = (await s.run()).queued.filter(({ kind }) => kind === "run.notice");
    assert.deepEqual(
      notices.map(({ payload }) => payload["reason"]),
      ["new-comments-expired"],
    );
  });

  it("gives a new command its own hour", async () => {
    const s = scene();
    s.comment(MONA, "bot:retry");
    assert.equal(reason(await s.run()), "new-comments");
    s.h.clock.advance(61 * MINUTE);
    // Another command arrives after an hour in which no gate ran.
    s.comment(MONA, "bot:unhold");
    assert.equal(reason(await s.run()), "new-comments");
    s.h.clock.advance(59 * MINUTE);
    assert.equal(reason(await s.run()), "new-comments");
    s.h.clock.advance(2 * MINUTE);
    assert.notEqual(reason(await s.run()), "new-comments", "no command arrived since");
  });

  it("fails closed when the comments cannot be read", async () => {
    const s = scene();
    s.h.host.fail("comments.list", "forbidden");
    assert.notEqual(reason(await s.run()), "gate-pass");
    assert.equal(merged(s), 0);
  });

  it("with consent by command, sees an edit into off at once, as the event does", async () => {
    const s = scene(BY_COMMAND);
    await s.handle(s.comment(MONA, "bot:on"));
    const other = s.comment(MONA, "bot:retry");
    await s.handle(other);
    await s.h.store.supersedeQueued(s.key, "test");
    assert.equal(reason(await s.run()), "gate-pass");

    s.h.clock.advance(MINUTE);
    s.h.host.editComment(s.target, other.id, { body: "bot:off", editor: EVE });
    const report = await s.run();
    assert.equal(reason(report), "new-comments");
    assert.deepEqual(kinds(report.queued), ["comment", "run.merge"]);
    await s.handle(other);
    assert.equal((await s.h.deps.readConsent(s.pr.ref)).granted, false);
    assert.equal(reason(await s.run()), "no-consent");
  });
});

describe("consent by command, for an account that may opt in only by its role", () => {
  interface ByRole extends Scene {
    /** What the code host says about EVE's right to opt in. */
    answer: () => Promise<boolean>;
  }
  const byRole = async (): Promise<ByRole> => {
    const { settings } = createHarness();
    assert.ok(settings);
    const { forgePermission } = ROLE_FROM_HOST.settings?.authz?.sources ?? {};
    assert.ok(forgePermission);
    const sources = { ...settings.authz.sources, forgePermission };
    const s: ByRole = Object.assign(
      scene({
        settings: {
          ...BY_COMMAND.settings,
          authz: { ...settings.authz, sources },
          optInByRole: (_repo, { id }) => (id === EVE.id ? s.answer() : Promise.resolve(false)),
        },
      }),
      { answer: () => Promise.resolve(true) },
    );
    s.h.permissions.setPermission(EVE.id, "admin");
    await s.handle(s.comment(MONA, "bot:on"));
    await s.h.store.supersedeQueued(s.key, "test");
    return s;
  };

  it("holds the merge for the off of that account, whose event was just read", async () => {
    const s = await byRole();
    const off = s.comment(EVE, "bot:off");
    await s.event(off, { authorId: EVE.id });
    assert.equal(reason(await s.run(true)), "new-comments");
    assert.equal(merged(s), 0);
    await s.handle(off);
    assert.equal(reason(await s.run()), "no-consent");
  });

  it("takes the on of that account as the answer to an earlier off", async () => {
    const s = await byRole();
    await s.handle(s.comment(MONA, "bot:off"));
    await s.handle(s.comment(EVE, "bot:on"));
    await s.h.store.supersedeQueued(s.key, "test");
    assert.equal(reason(await s.run()), "gate-pass");
  });

  it("waits while the role cannot be read, says nothing, and asks again at the next look", async () => {
    const s = await byRole();
    s.comment(EVE, "bot:off");
    s.answer = () => Promise.reject(new HostError("forbidden", "no access"));
    for (let look = 0; look < 3; look += 1) {
      const report = await s.run();
      assert.equal(reason(report), "command-role-unread");
      assert.ok(report.queued.every(({ kind }) => kind !== "run.notice"));
      s.h.clock.advance(5 * MINUTE);
    }
    s.h.clock.advance(50 * MINUTE);
    const [notice] = (await s.run()).queued.filter(({ kind }) => kind === "run.notice");
    assert.equal(notice?.payload["reason"], "command-role-unread-expired");
    assert.match(
      JSON.stringify(notice.payload["detail"]),
      /role of an account .* could not be read/u,
    );
    // The role says now that this account may not stop anything.
    s.answer = () => Promise.resolve(false);
    s.h.permissions.setPermission(EVE.id, "read");
    assert.equal(reason(await s.run()), "gate-pass");
  });
});

describe("a comment whose author's role cannot be read", () => {
  for (const [text, expected] of [
    ["bot:off", "command-role-unread"],
    ["bot:retry", "gate-pass"],
    ["bot:unhold", "gate-pass"],
    ["bot:fix", "gate-pass"],
  ] as const) {
    it(`${text}: ${expected}`, async () => {
      const s = scene(ROLE_FROM_HOST);
      s.comment(EVE, text);
      s.h.permissions.failWith = new Error("no answer");
      assert.equal(reason(await s.run()), expected);
    });
  }
});

describe("a comment by an account without an id", () => {
  it("counts for nothing, whoever else wrote or edited one, as for its event", async () => {
    const s = scene(ROLE_FROM_HOST);
    s.h.permissions.setPermission(MONA.id, "admin");
    s.comment({ login: MONA.login }, "bot:off");
    s.comment({ login: EVE.login }, "bot:off");
    assert.equal(reason(await s.run()), "gate-pass");
    const [first] = await s.h.host.comments.list(s.target);
    assert.ok(first);
    assert.equal((await s.handle(first)).job.outcome?.reason, "denied");
  });

  it("does not vouch for the text of a maintainer that it edited", async () => {
    const { settings } = createHarness(ROLE_FROM_HOST);
    assert.ok(settings);
    const authz = { ...settings.authz, edited: "trusted-editor" as const };
    const s = scene({ settings: { authz } });
    s.h.permissions.setPermission(MONA.id, "admin");
    for (const login of [MONA.login, EVE.login]) {
      const { id } = s.comment(MONA, "Thank you!");
      s.h.host.editComment(s.target, id, { body: "bot:retry", editor: { login } });
    }
    assert.equal(reason(await s.run()), "gate-pass");
    s.comment(MONA, "bot:retry");
    assert.equal(reason(await s.run()), "new-comments", "a maintainer's own text still counts");
  });
});

describe("a comment that nobody handled yet, right before the merge", () => {
  it("sends nothing when a command arrives after the last facts were read", async () => {
    // Ownership is read when the job starts, and again after the last look at the facts.
    let asked = 0;
    const s: Scene = scene({}, {}, (h) => ({
      mayAct: () => {
        asked += 1;
        if (asked === 2) s.comment(MONA, "bot:off");
        return Promise.resolve({ allowed: true, epoch: h.epoch });
      },
    }));
    const report = await s.run(true);
    assert.equal(asked, 2);
    assert.equal(reason(report), "new-comments");
    assert.equal(merged(s), 0);
    assert.equal(await s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha), null);
  });

  it("lists the comments once per look", async () => {
    const s = scene({}, { deleteBranch: false });
    await s.run(true);
    assert.equal(merged(s), 1);
    assert.equal(
      s.h.host.callsTo("comments.list").length,
      5,
      "plan, facts again, last look, and at its turn the last look beside the facts",
    );
  });

  it("takes a pull request out of the merge queue for an off, and not for another command", async () => {
    const s = scene({}, { mode: "queue" });
    await s.run(true);
    s.comment(MONA, "bot:retry");
    s.h.clock.advance(MINUTE);
    await s.run(true);
    const entry = () => s.h.host.need("mergeQueue").entry(s.pr.ref);
    assert.notEqual(await entry(), null);
    s.comment(MONA, "bot:off");
    s.h.clock.advance(MINUTE);
    await s.run(true);
    assert.equal(await entry(), null);
    assert.equal(reason(await s.run()), "new-comments", "the gate queues the job of the off");
  });
});
