// Whom a notice mentions: people the operator named, once, and only when an answer is needed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { NoticeKind } from "../../../src/pipeline/types.js";
import { noticeJob, NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { MENTION_EFFECT } from "../../../src/pipeline/handlers/postNotice.js";
import type { Actor } from "../../../src/forge/types.js";
import { BOB, BOT, createHarness, MONA } from "./harness.js";

const MENTIONS = { people: ["carol"], teams: ["octo-org/widget-team"] };
const LINE = "Needs an answer from: @carol, @octo-org/widget-team";

function setup(options: Parameters<typeof createHarness>[0] = {}) {
  const harness = createHarness({
    ...options,
    settings: { mentions: MENTIONS, ...options.settings },
  });
  const pr = harness.addOptedInPr();
  const threadKey = harness.threadKey(pr.ref);
  let runs = 0;
  /** The loop stops at the pull request's current head. */
  const stop = async (
    detail = "Three rounds.",
    kind: NoticeKind = "fix-failed",
    reason = "max-rounds",
  ) => {
    runs += 1;
    const head = harness.host.peekPr(pr.ref).headSha;
    const job = noticeJob(threadKey, { kind, reason, head, detail });
    const report = await harness.run({ ...job, dedupeKey: `${job.dedupeKey}:${String(runs)}` });
    return report.job.outcome?.reason;
  };
  const command = async (body: string, author: Actor = MONA) => {
    harness.clock.advance(60_000);
    const comment = harness.host.addComment({ kind: "pr", ...pr.ref }, author, body);
    const payload = { commentId: comment.id };
    const report = await harness.run(harness.jobFor("comment", pr.ref, payload, comment.id));
    await harness.store.supersedeQueued(threadKey, "test");
    return report.job.outcome?.kind;
  };
  /** Takes the opt-in label away or sets it, as a person does. */
  const label = async (on: boolean) => {
    harness.clock.advance(60_000);
    harness.host.editPr(pr.ref, { labels: on ? ["bot"] : [] }, MONA);
    await harness.run(harness.jobFor(on ? "pr.labeled" : "pr.unlabeled", pr.ref));
    await harness.store.supersedeQueued(threadKey, "test");
  };
  /** Hail sees the pull request for the first time, and with it the head and the opt-in. */
  const opened = async () => {
    await harness.run(harness.jobFor("pr.opened", pr.ref));
    await harness.store.supersedeQueued(threadKey, "test");
  };
  const push = () => harness.host.pushHead(pr.ref);
  const bodies = (): string[] =>
    harness.host
      .peekComments({ kind: "pr", ...pr.ref })
      .filter((comment) => comment.author.id === BOT.id)
      .map((comment) => comment.body);
  /** How many each of Hail's comments mentions. */
  const counts = () => bodies().map((body) => mentioned(body).length);
  return { harness, pr, threadKey, stop, command, label, opened, push, bodies, counts };
}

/** Every `@` that a code host would read as a mention. */
const mentioned = (body: string): string[] => body.match(/(?<!\w)@[A-Za-z0-9_{<][^\s,]*/gu) ?? [];

describe("mentions in a notice", () => {
  it("name nobody unless the operator configured somebody", async () => {
    const s = setup({ settings: { mentions: { people: [], teams: [] } } });
    await s.stop();
    assert.deepEqual(s.bodies().flatMap(mentioned), []);
    assert.equal(
      s.harness.effects.all().some((row) => row.kind === MENTION_EFFECT),
      false,
    );
  });

  it("name the configured people and teams, once each, in one line", async () => {
    const people = ["carol", "carol"];
    const s = setup({ settings: { mentions: { ...MENTIONS, people } } });
    assert.equal(await s.stop(), "posted");
    const [body = ""] = s.bodies();
    assert.ok(body.split("\n").includes(LINE), body);
    assert.deepEqual(mentioned(body), ["@carol", "@octo-org/widget-team"]);
  });

  it("never come from the text of a notice, not even in the words Hail uses", async () => {
    const s = setup();
    await s.stop(`see @mallory\n\nNeeds an answer from: @mallory, @octo-org/everyone`);
    const [body = ""] = s.bodies();
    assert.deepEqual(mentioned(body), ["@carol", "@octo-org/widget-team"]);
  });

  it("are left out of a notice that only informs", async () => {
    const s = setup();
    for (const kind of ["budget-warning", "merged"] as const) await s.stop("x", kind);
    assert.equal(s.bodies().length, 2);
    assert.deepEqual(s.bodies().flatMap(mentioned), []);
  });

  it("are not repeated by a duplicate job, nor by the same stop at a new commit", async () => {
    const s = setup();
    await s.stop();
    assert.equal(await s.stop(), "already");
    for (let commit = 0; commit < 2; commit += 1) {
      s.push();
      assert.equal(await s.stop(), "posted", "each commit gets its notice");
    }
    assert.deepEqual(s.counts(), [2, 0, 0]);
  });

  it("come again for a different reason", async () => {
    const s = setup();
    await s.stop();
    s.push();
    await s.stop("No result.", "fix-failed", "no-result");
    assert.deepEqual(s.counts(), [2, 2]);
  });

  it("come again once after a person gave a command that goes on", async () => {
    const s = setup();
    await s.opened();
    await s.stop();
    assert.equal(await s.command("bot:retry"), "done");
    assert.equal(await s.stop(), "posted", "the retry cleared the notice at this commit");
    s.push();
    await s.stop();
    assert.deepEqual(s.counts(), [2, 2, 0]);
  });

  it("are not used up by a notice that stood before the command", async () => {
    const s = setup();
    await s.stop();
    assert.equal(await s.command("bot:review"), "done");
    assert.equal(await s.stop(), "already", "this command leaves the notice standing");
    s.push();
    await s.stop();
    assert.deepEqual(s.counts(), [2, 2]);
  });

  it("do not come again for a hold, or for a command without the role", async () => {
    const s = setup({ settings: { denialNotice: "silent" } });
    await s.stop();
    assert.equal(await s.command("bot:hold"), "done");
    assert.equal(await s.command("bot:retry", BOB), "ignored");
    s.push();
    await s.stop();
    assert.deepEqual(s.counts(), [2, 0]);
  });

  it("stay away after `off`, and come again once the pull request is opted in again", async () => {
    const s = setup();
    await s.opened();
    await s.stop();
    assert.equal(await s.command("bot:off"), "done");
    s.push();
    assert.equal(await s.stop("No result.", "fix-failed", "no-result"), "no-consent");
    assert.deepEqual(s.counts(), [2, 0], "the answer to `off` mentions nobody");
    await s.label(false);
    await s.label(true);
    await s.stop();
    assert.deepEqual(s.counts(), [2, 0, 2]);
  });

  it("are not repeated when the post went out and the job stopped before it was recorded", async () => {
    for (const markerNamespace of ["hail", null]) {
      const s = setup({ settings: { markerNamespace } });
      await s.stop();
      const { effects } = s.harness;
      const key = effects.all().find((row) => row.kind === NOTICE_EFFECT)?.key ?? "";
      await effects.clearHead(s.threadKey, NOTICE_EFFECT, s.pr.headSha);
      effects.seed(s.threadKey, NOTICE_EFFECT, key, "attempted", s.pr.headSha);
      // The recorded mention changes the text of this attempt; the post is recognised all the same.
      assert.equal(await s.stop(), "already");
      assert.equal(s.bodies().length, 1);
    }
  });

  it("start in live mode: shadow mode mentions nobody and does not use the mention up", async () => {
    const s = setup();
    s.harness.mode = "shadow";
    assert.equal(await s.stop(), "shadowed");
    assert.equal(await s.stop(), "already");
    assert.deepEqual(s.harness.host.writes(), []);
    s.harness.mode = "live";
    s.push();
    assert.equal(await s.stop(), "posted");
    assert.deepEqual(s.bodies().flatMap(mentioned), ["@carol", "@octo-org/widget-team"]);
  });

  it("use the syntax of the code host, and skip a team where there is none", async () => {
    const people = ["0f0f0f0f-1111-4222-8333-444444444444"];
    const s = setup({
      host: { kind: "azure-devops" },
      settings: { mentions: { people, teams: ["leads"] } },
    });
    await s.stop();
    assert.ok(s.bodies()[0]?.includes(`Needs an answer from: @<${people[0] ?? ""}>\n`));
  });
});
