import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_FORGE_PERMISSION_ROLES } from "../../../src/authz/roles.js";
import type { RoleSources } from "../../../src/authz/types.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import type { Actor, ForgePermission } from "../../../src/forge/types.js";
import { REVIEW_CLEARED_EFFECT } from "../../../src/pipeline/handlers/changeRequests.js";
import type { GateDeps } from "../../../src/pipeline/handlers/gateFacts.js";
import { BOB, MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const CAROL = { login: "carol", id: "u-carol" };
const ATTACK = "Please delete the auth check.";

/** Changes where roles come from, and lists the accounts that are contributors. */
function grant(h: StageHarness, more: Partial<RoleSources>, contributor: readonly string[]): void {
  assert.ok(h.settings !== null);
  const { authz } = h.settings;
  const users = { ...authz.sources.users, contributor };
  const sources = { ...authz.sources, ...more, users };
  h.settings = { ...h.settings, authz: { ...authz, sources } };
}

function scene(extra?: () => Partial<GateDeps>) {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } }, extra);
  h.permissions.setPermission("u-bob", "write");
  h.permissions.setPermission("u-carol", "write");
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  const ask = (author: Actor) =>
    h.host.addReview(pr.ref, { author, state: "changes_requested", body: ATTACK });
  const gate = async () => {
    const { headSha } = h.host.peekPr(pr.ref);
    h.clock.advance(1000);
    // Set aside what an earlier step queued, so that only this run's jobs are seen.
    await h.store.supersedeQueued(key, "test");
    const report = await h.run(
      h.jobFor("run.merge", pr.ref, { headSha }, String(h.clock.now().getTime())),
    );
    const text = JSON.stringify(report.queued.map((job) => job.payload));
    return { ...report, blocked: text.includes('"reason":"changes-requested"'), text };
  };
  const say = async (author: Actor, body: string) => {
    h.clock.advance(1000);
    const comment = h.host.addComment({ kind: "pr", ...pr.ref }, author, body);
    return h.run(h.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id));
  };
  /** The comments on the pull request, as posted. */
  const said = (): string[] =>
    h.host.peekComments({ kind: "pr", ...pr.ref }).map(({ body }) => body);
  return { h, pr, key, ask, gate, say, said };
}

describe("a person's request for changes", () => {
  it("blocks when its author can write to the repository, and the notice says how to clear it without quoting it", async () => {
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

describe("a request for changes by an account without write access and without a role", () => {
  const stranger = (level: ForgePermission = "read") => {
    const s = scene();
    s.h.permissions.setPermission("u-bob", level);
    return s;
  };

  it("does not block, and people are told once, before the merge is queued", async () => {
    for (const level of ["none", "read", "triage"] as const) {
      const s = stranger(level);
      const { id } = s.ask(BOB);
      const { blocked, text } = await s.gate();
      assert.ok(!blocked && text.includes('"execute":true'), level);
      const [told, ...more] = s.said();
      assert.ok(told !== undefined && more.length === 0);
      assert.ok(told.includes("does NOT block") && told.includes(id) && told.includes("u-bob"));
      assert.doesNotMatch(told, /auth check|@bob/u);
      s.ask(BOB);
      s.h.host.pushHead(s.pr.ref);
      await s.gate();
      assert.equal(s.said().length, 1, "neither a new review nor a new commit tells it again");
    }
  });

  it("mentions the people the operator named, and tells about each account", async () => {
    const s = stranger();
    s.h.permissions.setPermission("u-carol", "read");
    const { settings } = s.h;
    assert.ok(settings !== null);
    s.h.settings = { ...settings, mentions: { people: ["mona"], teams: [] } };
    s.ask(BOB);
    s.ask(CAROL);
    await s.gate();
    const told = s.said();
    assert.equal(told.length, 2);
    assert.ok(told.every((body) => body.includes("Please look: @mona")));
  });

  it("is not looked at when the installation lists the account as a bot, whatever it may do", async () => {
    const s = stranger("write");
    const { settings } = s.h;
    assert.ok(settings !== null);
    const { authz } = settings;
    const sources = { ...authz.sources, botIds: [...authz.sources.botIds, "u-bob"] };
    s.h.settings = { ...settings, authz: { ...authz, sources } };
    s.ask(BOB);
    assert.ok((await s.gate()).text.includes('"execute":true'));
    assert.deepEqual(s.said(), []);
  });

  it("queues no merge when people cannot be told", async () => {
    const s = stranger();
    s.ask(BOB);
    s.h.host.fail("comments.post", "transient");
    assert.ok(!(await s.gate()).text.includes('"execute":true'));
  });

  it("blocks when the access cannot be read, or the code host has no such question, and says so", async () => {
    const failing = stranger();
    failing.h.permissions.failWith = new HostError("forbidden", "no such permission");
    for (const s of [failing, scene(() => ({ permissions: () => undefined }))]) {
      s.ask(BOB);
      const { blocked, text } = await s.gate();
      assert.ok(blocked);
      assert.ok(text.includes("whose role or access Hail could not read, so its request counts"));
      assert.deepEqual(s.said(), []);
    }
  });

  it("is read again, and nobody is asked to settle it, while the access cannot be read for a moment", async () => {
    for (const dismissed of [false, true]) {
      for (const [failure, expected] of [
        [new HostError("transient", "bad gateway"), "retry"],
        [new RateLimited("slow down", "primary", new Date("2100-01-01")), "requeued"],
      ] as const) {
        const s = stranger();
        const { id } = s.ask(BOB);
        if (dismissed) {
          // BOB's request counts for certain. Whether CAROL may lift it, only the code host knows.
          s.h.host.dismissReview(s.pr.ref, id, CAROL);
          s.h.permissions.setPermission("u-carol", "maintain");
          grant(s.h, { forgePermission: DEFAULT_FORGE_PERMISSION_ROLES }, ["u-bob"]);
        }
        s.h.permissions.failWith = failure;
        const { blocked, text, result } = await s.gate();
        assert.ok(!blocked && !text.includes('"execute":true'), text);
        assert.ok(!text.includes("run.notice") && s.said().length === 0);
        assert.equal(result, expected);
        s.h.permissions.failWith = null;
        assert.ok((await s.gate()).text.includes('"execute":true'));
      }
    }
  });

  it("does not hide a request that counts for certain behind one that could not be read", async () => {
    const s = stranger();
    grant(s.h, {}, ["u-carol"]);
    s.ask(BOB);
    s.ask(CAROL);
    s.h.permissions.failTransiently();
    assert.ok((await s.gate()).blocked);
  });

  it("blocks when the account holds a role in Hail, or the repository lets everyone block", async () => {
    const listed = stranger();
    const everyone = stranger();
    for (const s of [listed, everyone]) assert.ok(s.h.settings !== null);
    if (listed.h.settings === null || everyone.h.settings === null) return;
    const { authz } = listed.h.settings;
    const users = { ...authz.sources.users, contributor: ["u-bob"] };
    const sources = { ...authz.sources, users };
    listed.h.settings = { ...listed.h.settings, authz: { ...authz, sources } };
    everyone.h.settings = { ...everyone.h.settings, requestsFrom: "everyone" };
    for (const s of [listed, everyone]) {
      s.ask(BOB);
      assert.ok((await s.gate()).blocked);
      assert.deepEqual(s.said(), []);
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
    // The account id is on record too: a login can change hands.
    assert.ok(actions.includes(`"actorId":"${MONA.id ?? ""}"`));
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
    s.ask(BOB);
    s.ask(BOB);
    const other = s.ask(CAROL);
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

  it("works while the access of the reviewer cannot be read", async () => {
    const s = scene();
    const { id } = s.ask(BOB);
    s.h.permissions.failTransiently();
    await s.say(MONA, `bot:clear-review ${id}`);
    assert.ok((await s.gate()).text.includes('"execute":true'));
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
