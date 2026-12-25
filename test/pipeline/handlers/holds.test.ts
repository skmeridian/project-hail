import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError } from "../../../src/forge/types.js";
import type { Actor, Comment } from "../../../src/forge/types.js";
import type { Scope } from "../../../src/pipeline/handlers/common.js";
import { describeHolds, holdsInForce, removerOf } from "../../../src/pipeline/handlers/holds.js";
import type { HoldsInForce } from "../../../src/pipeline/handlers/holds.js";
import { ALICE, BOT, MONA, createHarness } from "./harness.js";
import type { HarnessOptions } from "./harness.js";

const EVE: Actor = { login: "eve", id: "u-eve" };
const HELD = "Adds a widget.\n\nbot:hold-merge until Friday";
const FREE = "Adds a widget.";

/** Pull request 7 by alice, who has no role; mona is the maintainer. */
function setup(options: HarnessOptions = {}, body = FREE) {
  const h = createHarness(options);
  const pr = h.addOptedInPr({ body });
  const { ref } = pr;
  const target = { kind: "pr" as const, ...ref };
  const { settings } = h;
  assert.ok(settings);
  const look = async (): Promise<HoldsInForce> => {
    const host = h.deps.forges.get(ref.repo.forgeId);
    const roles = new Map<string, never>();
    const scope: Scope = { host, repo: ref.repo, pr: ref, settings, epoch: 1, roles };
    return holdsInForce(h.deps, scope, h.threadKey(ref), await h.host.prs.get(ref));
  };
  return {
    ...{ h, ref, target, look },
    ids: async () => (await look()).byCommand.map(({ id }) => id),
    said: async () => describeHolds(await look(), settings).join(" "),
    edit: (next: string, editor: Actor) => {
      h.clock.advance(60_000);
      h.host.editPr(ref, { body: next }, editor);
    },
    comment: (author: Actor, text: string): Comment => {
      h.clock.advance(60_000);
      return h.host.addComment(target, author, text);
    },
    handle: (comment: Comment) =>
      h.run(h.jobFor("comment", ref, { commentId: comment.id }, comment.id)),
  };
}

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

describe("a hold in the description", () => {
  it("ends when a person who may lift a hold takes its line out", async () => {
    const s = setup({}, HELD);
    assert.equal((await s.look()).inBody.length, 1);
    s.edit(FREE, MONA);
    assert.deepEqual(await s.look(), { byCommand: [], inBody: [] });
    const [row] = await s.h.holds.history(s.h.threadKey(s.ref));
    assert.deepEqual(row?.liftedBy, { id: MONA.id, login: MONA.login });
    // Written again, it is a new hold.
    s.edit(HELD, ALICE);
    await s.look();
    s.edit(FREE, ALICE);
    assert.deepEqual(await s.ids(), ["description:2"]);
  });

  for (const [who, editor, options] of [
    ["its untrusted author", ALICE, {}],
    ["a stranger with a trusted login", { login: MONA.login, id: "u-other" }, {}],
    ["Hail itself", BOT, {}],
    ["a maintainer, under `body_trust: none`,", MONA, { settings: { holdEndsWithLine: false } }],
    ["nobody the code host names", MONA, { host: { capabilities: { editHistory: false } } }],
  ] as const) {
    it(`stays when ${who} takes its line out, until the command lifts it`, async () => {
      const s = setup(options, HELD);
      await s.look();
      s.edit(FREE, editor);
      assert.deepEqual(await s.ids(), ["description:1"]);
      assert.match(await s.said(), /line is gone.*Lift it with `bot:unhold`/u);
      // A trusted person who edits something else has not taken the line out.
      s.edit("Adds a big widget.", MONA);
      assert.deepEqual(await s.ids(), ["description:1"]);
      // Without the history the fake does not say who set the label, so no command runs there.
      if ("host" in options) return;
      await s.handle(s.comment(MONA, "bot:unhold"));
      assert.deepEqual(await s.ids(), []);
    });
  }

  it("goes by who took the line out, not by who edited last", async () => {
    const s = setup({}, HELD);
    await s.look();
    s.edit(FREE, ALICE);
    s.edit("Adds a big widget.", MONA);
    assert.deepEqual(await s.ids(), ["description:1"], "nobody looked in between");
    const t = setup({}, HELD);
    await t.look();
    t.edit(FREE, MONA);
    t.edit("Adds a big widget.", ALICE);
    assert.deepEqual(await t.ids(), []);
  });

  it("names nobody when the versions do not show it", () => {
    const free = { body: FREE, editor: MONA };
    const held = { body: HELD, editor: ALICE };
    const by = (revisions?: { body: string; editor: Actor | null }[]) =>
      removerOf({ body: FREE.replaceAll("\n", "\r\n") }, revisions, "bot:hold-merge");
    assert.equal(by([free, held]), MONA);
    assert.equal(by([{ body: "More.", editor: ALICE }, free, held]), null, "another text");
    for (const versions of [undefined, [], [free], [{ ...free, editor: null }, held]]) {
      assert.equal(by(versions), null);
    }
  });

  it("is recorded when the pull request is routed, before anything asks for holds", async () => {
    const s = setup({}, HELD);
    await s.h.run(s.h.jobFor("pr.labeled", s.ref));
    s.edit(FREE, ALICE);
    assert.deepEqual(await s.ids(), ["description:1"]);
  });

  it("stays while the editor's role cannot be read, and is asked about again", async () => {
    const s = setup(ROLE_FROM_HOST, HELD);
    await s.look();
    s.edit(FREE, MONA);
    s.h.permissions.failTransiently();
    assert.deepEqual(await s.ids(), ["description:1"]);
    s.h.permissions.failWith = null;
    s.h.permissions.setPermission(String(MONA.id), "admin");
    assert.deepEqual(await s.ids(), []);
  });
});

describe("a hold in a comment that no job has handled", () => {
  it("is in force and recorded, whoever changed or hid the comment", async () => {
    const s = setup();
    const plain = s.comment(MONA, "bot:hold");
    const hidden = s.comment(MONA, "bot:hold-merge until Friday");
    s.h.host.editComment(s.target, hidden.id, { minimized: true });
    const changed = s.comment(MONA, "Nice.");
    s.h.host.editComment(s.target, changed.id, { body: "bot:hold", editor: EVE });
    for (const [author, text] of [
      [EVE, "bot:hold"],
      [ALICE, "bot:hold"],
      [BOT, "bot:hold"],
      [MONA, "> bot:hold"],
      [MONA, "I would not use bot:hold here."],
    ] as const) {
      s.comment(author, text);
    }
    const expected = [plain, hidden, changed].map(({ id }) => `comment:${id}`);
    assert.deepEqual(await s.ids(), expected);
    const stored = await s.h.holds.active(s.h.threadKey(s.ref));
    assert.deepEqual(
      stored.map(({ id, placedBy }) => [id, placedBy.id]),
      expected.map((id) => [id, MONA.id]),
    );
  });

  it("stays lifted, and an `unhold` lifts one that was never handled", async () => {
    const s = setup();
    s.comment(MONA, "bot:hold");
    await s.handle(s.comment(MONA, "bot:unhold"));
    assert.deepEqual(await s.ids(), []);
  });

  it("counts while its author's role cannot be read, and the text says so", async () => {
    const s = setup(ROLE_FROM_HOST);
    const { id } = s.comment(EVE, "bot:hold");
    s.h.permissions.failTransiently();
    assert.deepEqual(await s.ids(), [`comment:${id}`]);
    assert.match(await s.said(), new RegExp(`comment ${id}\\. Hail could not read`, "u"));
    s.h.permissions.failWith = null;
    assert.deepEqual(await s.ids(), [], "an answer without a role holds nothing");
  });

  it("is never missed because of the limit on commands", async () => {
    const one = { max: 1, windowMs: 3_600_000 };
    const s = setup({ settings: { rateLimits: { perActor: one, perPr: one } } });
    await s.handle(s.comment(MONA, "bot:review"));
    const { job } = await s.handle(s.comment(MONA, "bot:hold"));
    assert.equal(job.outcome?.kind, "done");
  });

  it("fails closed when the comments cannot be read", async () => {
    const s = setup();
    s.h.host.fail("comments.list", "transient");
    await assert.rejects(s.look(), HostError);
  });
});
