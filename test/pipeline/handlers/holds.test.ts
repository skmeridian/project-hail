import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError } from "../../../src/forge/types.js";
import type { Actor, Comment } from "../../../src/forge/types.js";
import type { Scope } from "../../../src/pipeline/handlers/common.js";
import { holdWords } from "../../../src/util/holdTag.js";
import {
  asksToHold,
  describeHolds,
  holdsInForce,
  removersOf,
} from "../../../src/pipeline/handlers/holds.js";
import type { HoldsInForce } from "../../../src/pipeline/handlers/holds.js";
import { renderNotice, tagHint } from "../../../src/pipeline/notices.js";
import { bodyHolds } from "../../../src/pipeline/trust.js";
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
    const scope: Scope = {
      host,
      repo: ref.repo,
      pr: ref,
      settings,
      epoch: 1,
      permissions: undefined,
      roles,
    };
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

  const OTHER = "Adds a widget.\n\nbot:hold-merge until Monday";
  for (const [name, edits] of [
    [
      "a hold of its own",
      [
        [FREE, ALICE],
        [OTHER, MONA],
        [FREE, MONA],
      ],
    ],
    [
      "the same line again",
      [
        [FREE, ALICE],
        [HELD, MONA],
        [FREE, MONA],
      ],
    ],
    [
      "what was left of two",
      [
        [`${HELD}\nbot:hold-merge`, MONA],
        [HELD, ALICE],
        [FREE, MONA],
      ],
    ],
  ] as const) {
    it(`stays when a maintainer takes out ${name}, after somebody else took the hold out`, async () => {
      const s = setup({}, HELD);
      await s.look();
      for (const [body, editor] of edits) s.edit(body, editor);
      assert.deepEqual(await s.ids(), ["description:1"]);
    });
  }

  it("ends when maintainers made every removal, whatever happened before it was recorded", async () => {
    const s = setup({}, HELD);
    await s.look();
    s.edit(FREE, ALICE);
    assert.deepEqual(await s.ids(), ["description:1"]);
    await s.handle(s.comment(MONA, "bot:unhold"));
    s.edit(HELD, ALICE);
    await s.look();
    for (const body of [FREE, OTHER, FREE]) s.edit(body, MONA);
    assert.deepEqual(await s.look(), { byCommand: [], inBody: [] });
  });

  it("names everybody who took one out since then, and nobody when it does not show", () => {
    const day = (n: number) => `2026-01-0${String(n)}T00:00:00Z`;
    const free = { body: FREE, editor: MONA, editedAt: day(5) };
    const held = { body: HELD, editor: ALICE, editedAt: day(4) };
    const old = { ...free, editor: EVE, editedAt: day(3) };
    const all = [free, held, old, { ...held, editedAt: day(2) }];
    const by = (revisions?: Parameters<typeof removersOf>[1], since: string | null = day(4)) =>
      removersOf(
        { body: FREE.replaceAll("\n", "\r\n") },
        revisions,
        ["bot:hold-merge"],
        since === null ? null : new Date(since),
      );
    assert.deepEqual(by(all), [MONA]);
    assert.deepEqual(by(all, day(3)), [MONA, EVE], "in the same second as the record");
    assert.deepEqual(by(all, null), [MONA, EVE], "not known since when");
    const timeless = all.map(({ body, editor }) => ({ body, editor }));
    assert.deepEqual(by(timeless), [MONA, EVE], "not known when they were made");
    assert.deepEqual(by([{ ...free, editor: null }, held]), [null]);
    assert.deepEqual(by([{ body: "More.", editor: ALICE }, free, held]), [], "another text");
    for (const versions of [undefined, [], [free]]) assert.deepEqual(by(versions), []);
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

  /** Mona's hold and unhold, `apart` ms from each other; Hail is told of the hold only by `later`. */
  async function lost(first: "bot:hold" | "bot:unhold", apart: number) {
    const s = setup();
    const { comments } = s.h.deps.forges.get(s.ref.repo.forgeId);
    const list = comments.list.bind(comments);
    const write = (text: string): Comment => s.h.host.addComment(s.target, MONA, text);
    s.h.clock.advance(60_000);
    const one = write(first);
    s.h.clock.advance(apart);
    const two = write(first === "bot:hold" ? "bot:unhold" : "bot:hold");
    const [hold, unhold] = first === "bot:hold" ? [one, two] : [two, one];
    Object.assign(comments, {
      list: async (of: typeof s.target) => (await list(of)).filter(({ id }) => id !== hold.id),
    });
    await s.handle(unhold);
    Object.assign(comments, { list });
    return { ...s, hold };
  }

  for (const [name, first, apart, stands] of [
    ["is over when a later `unhold` ran before Hail knew of it", "bot:hold", 1_000, false],
    ["holds when it is newer than the `unhold`", "bot:unhold", 1_000, true],
    ["holds when both are from the same second", "bot:hold", 0, true],
  ] as const) {
    it(name, async () => {
      const looked = await lost(first, apart);
      const expected = stands ? [`comment:${looked.hold.id}`] : [];
      assert.deepEqual(await looked.ids(), expected, "found by a look");
      const told = await lost(first, apart);
      await told.handle(told.hold);
      const active = await told.h.holds.active(told.h.threadKey(told.ref));
      assert.deepEqual(
        active.map(({ id }) => id),
        stands ? [`comment:${told.hold.id}`] : [],
        "handled late",
      );
    });
  }

  it("holds when its text was changed after the `unhold`", async () => {
    const s = setup();
    const old = s.comment(MONA, "Nice.");
    await s.handle(s.comment(MONA, "bot:unhold"));
    s.h.clock.advance(60_000);
    s.h.host.editComment(s.target, old.id, { body: "bot:hold" });
    assert.deepEqual(await s.ids(), [`comment:${old.id}`]);
  });

  it("is not lifted by an `unhold` that was refused", async () => {
    const s = setup();
    const hold = s.comment(MONA, "bot:hold");
    await s.handle(s.comment(EVE, "bot:unhold"));
    assert.deepEqual(await s.ids(), [`comment:${hold.id}`]);
  });

  for (const edited of ["ignore", "trusted-editor"] as const) {
    it(`counts whoever edited it, by its event as by a look (edited: ${edited})`, async () => {
      const { settings } = createHarness();
      assert.ok(settings);
      for (const byEvent of [true, false]) {
        const s = setup({ settings: { authz: { ...settings.authz, edited } } });
        const holds = [EVE, BOT, MONA].map((editor) => {
          const { id } = s.comment(MONA, "Nice.");
          return s.h.host.editComment(s.target, id, { body: "bot:hold", editor });
        });
        for (const comment of byEvent ? holds : []) await s.handle(comment);
        if (!byEvent) await s.look();
        const active = await s.h.holds.active(s.h.threadKey(s.ref));
        assert.deepEqual(
          active.map(({ id }) => id),
          holds.map(({ id }) => `comment:${id}`),
        );
      }
    });
  }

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

describe("holds after `commands.hold` was renamed", () => {
  const { settings } = createHarness();
  assert.ok(settings);
  const tags = { ...settings.tags, unhold: "own:go" };
  const renamed: HarnessOptions = {
    settings: { holdMarkers: ["own:wait", "bot:hold-merge"], tags },
  };

  for (const word of ["own:wait", "bot:hold-merge", "bot:hold"]) {
    it(`a look at the comments finds ${word}, and only the new word lifts it`, async () => {
      const s = setup(renamed);
      const { id } = s.comment(MONA, `**${word}**: until Friday`);
      assert.deepEqual(await s.ids(), [`comment:${id}`]);
      await s.handle(s.comment(MONA, "bot:unhold"));
      assert.deepEqual(await s.ids(), [`comment:${id}`]);
      await s.handle(s.comment(MONA, "own:go"));
      assert.deepEqual(await s.ids(), []);
    });
  }

  for (const word of ["own:wait", "bot:hold-merge"]) {
    it(`${word} in the description ends by who took it out`, async () => {
      const held = `Adds a widget.\n\n${word}`;
      const trusted = setup(renamed, held);
      assert.match(
        await trusted.said(),
        /with `own:wait` or `bot:hold-merge` on line 3.*`own:go` is needed as well/u,
      );
      trusted.edit(FREE, MONA);
      assert.deepEqual(await trusted.ids(), []);
      const untrusted = setup(renamed, held);
      await untrusted.look();
      untrusted.edit(FREE, ALICE);
      assert.deepEqual(await untrusted.ids(), ["description:1"]);
    });
  }

  it("changing one of the words into the other lifts nothing", async () => {
    const s = setup(renamed, "Adds a widget.\n\nbot:hold-merge");
    await s.look();
    s.edit("Adds a widget.\n\nown:wait", MONA);
    assert.equal((await s.look()).inBody.length, 1);
    s.edit(FREE, ALICE);
    assert.deepEqual(await s.ids(), ["description:1"]);
  });

  it("names a line once when the default word is configured in capitals", () => {
    const holdMarkers = holdWords("Bot:Hold-Merge", true);
    const inBody = bodyHolds("bot:hold-merge", holdMarkers);
    assert.equal(inBody.length, 1);
    const [text] = describeHolds({ byCommand: [], inBody }, { ...settings, holdMarkers });
    assert.match(text ?? "", /with `Bot:Hold-Merge` on line 1\./u);
  });
});

describe("Hail's own words about a hold", () => {
  /** Hail posts from an account that the configuration does not know as its own, and calls a maintainer. */
  const POSTS_AS: Actor = { login: "widget-helper", id: "u-helper" };

  it("ask for none, even when Hail does not know its own account", async () => {
    const s = setup({}, HELD);
    const { settings } = s.h;
    assert.ok(settings);
    const { sources } = settings.authz;
    Object.assign(sources, { botIds: [] });
    Object.assign(sources.users, { maintainer: [String(MONA.id), String(POSTS_AS.id)] });
    // Its request would count: the wording alone protects.
    const asked = s.comment(POSTS_AS, "bot:hold");
    assert.deepEqual(await s.ids(), [`comment:${asked.id}`]);

    const all: HoldsInForce = {
      byCommand: [
        { id: "comment:1", reason: "bot:hold" },
        { id: "comment:2", reason: "bot:hold-merge", unsure: true },
        { id: "description:1", reason: "bot:hold" },
        { id: "by-hand", reason: "bot:hold" },
      ],
      inBody: [{ line: 3, reason: "bot:hold-merge" }],
    };
    const places = describeHolds(all, settings);
    assert.equal(places.length, 4);
    const refused = `The command ${tagHint(settings.tags.hold)} was not run: it was not authorised.`;
    const texts = [...places, refused];
    const notice = renderNotice(
      {
        ...{ kind: "gate-blocked", reason: "hold", head: "a".repeat(40) },
        ...{ threadKey: s.h.threadKey(s.ref), what: texts.join(" "), why: refused, actions: texts },
      },
      { markerNamespace: null, commandTags: Object.values(settings.tags) },
    );
    assert.ok(notice.includes(settings.holdMarkers[0] ?? "?"));
    for (const text of [...texts, notice]) {
      assert.equal(asksToHold(text, settings), false, text);
      s.comment(POSTS_AS, text);
    }
    assert.deepEqual(await s.ids(), [`comment:${asked.id}`]);
  });
});
