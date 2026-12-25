// Whom a notice mentions: people the operator named, once, and only when an answer is needed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { NoticeKind } from "../../../src/pipeline/types.js";
import { noticeJob, NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { MENTION_EFFECT } from "../../../src/pipeline/handlers/postNotice.js";
import { createHarness } from "./harness.js";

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
  const stop = async (detail = "Three rounds.", kind: NoticeKind = "fix-failed") => {
    runs += 1;
    const job = noticeJob(threadKey, { kind, reason: "max-rounds", head: pr.headSha, detail });
    const report = await harness.run({ ...job, dedupeKey: `${job.dedupeKey}:${String(runs)}` });
    return report.job.outcome?.reason;
  };
  const bodies = (): string[] =>
    harness.host.peekComments({ kind: "pr", ...pr.ref }).map((comment) => comment.body);
  return { harness, pr, threadKey, stop, bodies };
}

/** Every `@` that a code host would read as a mention. */
const mentioned = (body: string): string[] => body.match(/@[A-Za-z0-9_{<][^\s,]*/gu) ?? [];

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

  it("are not repeated by a duplicate job, nor when a retry command ends in the same stop", async () => {
    const s = setup();
    await s.stop();
    assert.equal(await s.stop(), "already");
    // What a trusted retry does to the notices at this head.
    await s.harness.effects.clearHead(s.threadKey, NOTICE_EFFECT, s.pr.headSha);
    assert.equal(await s.stop(), "posted");
    assert.equal(s.bodies().length, 2);
    assert.equal(s.bodies().flatMap(mentioned).length, 2, "only the first notice mentions");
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
