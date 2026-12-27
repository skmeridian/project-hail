import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import type { BaseChange } from "../../../src/pipeline/gate/inputs.js";
import { BASE_LOSS_ACCEPTED_EFFECT } from "../../../src/pipeline/gate/lostBase.js";
import { ALICE, BOT } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const MERGE = "c".repeat(40);
const PATH = "src/my widget.ts";
const LOST: BaseChange = {
  ...{ what: "lost", merge: MERGE, path: PATH, found: 0, distinctive: 1 },
  missing: ["return total;"],
};

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  gate(): Promise<RunReport>;
  merge(): Promise<RunReport>;
  notices(): Promise<number>;
  accept(): Promise<void>;
  said(): string[];
  sent(): number;
}

/** A pull request that passes every other condition, with a merge that lost a change of the base. */
function scene(mode: "block" | "report", changes: readonly BaseChange[] = [LOST]): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.gateConfig = { ...h.gateConfig, lostBaseChanges: mode };
  assert.ok(h.settings);
  h.settings = { ...h.settings, lostBaseChanges: mode };
  const { facts } = h.stage;
  const scans = async (pr: PullRequest) => ({
    ...(await facts.scans(pr)),
    "base-changes": { head: pr.headSha, outcome: "blocked", baseChanges: changes } as const,
  });
  Object.assign(h.stage, { facts: { ...facts, scans } });
  Object.assign(h.deps, { mergeStep: h.stage });
  const pr = h.addOptedInPr();
  h.permissions.setPermission(ALICE.id ?? "", "write");
  const target = { kind: "pr", ...pr.ref } as const;
  const key = h.threadKey(pr.ref);
  const said = (): string[] =>
    h.host
      .peekComments(target)
      .filter(({ author }) => author.id === BOT.id)
      .map(({ body }) => body);
  const run = async (payload: { execute?: true }): Promise<RunReport> => {
    await h.store.supersedeQueued(key, "test", ["run.merge"]);
    return h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha, ...payload }));
  };
  return {
    ...{ h, pr, said },
    gate: () => run({}),
    merge: () => run({ execute: true }),
    notices: async () => {
      const jobs = await h.store.list({ states: ["queued"], kinds: ["run.notice"] });
      for (const { kind, threadKey, payload, dedupeKey } of jobs) {
        await h.store.supersedeQueued(threadKey, "test", ["run.notice"]);
        await h.run({ kind, threadKey, payload, dedupeKey: dedupeKey ?? "" });
      }
      return jobs.length;
    },
    accept: async () => {
      h.clock.advance(60_000);
      const offered = [
        ...said()
          .join("\n")
          .matchAll(/`(bot:accept-base-loss [^`]+)`/gu),
      ].flatMap((hit) => (hit[1] === undefined ? [] : [hit[1]]));
      const commands =
        offered.length > 0
          ? offered
          : [`bot:accept-base-loss ${MERGE} ${JSON.stringify(PATH)} -- the reason in words`];
      const body = commands
        .map((command) => command.replace("the reason in words", "the widget was rewritten"))
        .join("\n");
      const { id } = h.host.addComment(target, ALICE, body);
      await h.run(h.jobFor("comment", pr.ref, { commentId: id }, id));
    },
    sent: () => h.host.callsTo("prs.merge").length,
  };
}

describe("a change of the base that a merge lost, from the gate to the merge", () => {
  it("stops with one notice, whose command, pasted with a reason, lets the merge go on", async () => {
    const s = scene("block");
    const first = await s.gate();
    assert.match(first.job.outcome?.reason ?? "", /^base-changes-lost-[0-9a-f]{12}$/u);
    await s.notices();
    await s.gate();
    await s.notices();
    const told = s.said().filter((body) => body.includes("left out a change of the base"));
    assert.equal(told.length, 1);
    assert.match(told[0] ?? "", /return total;/u);
    await s.accept();
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  it("does not merge when the loss was found after the gate had passed", async () => {
    const s = scene("block");
    assert.notEqual((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(s.sent(), 0);
    await s.accept();
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(s.sent(), 1);
  });

  it("with `report` says it once and merges", async () => {
    const s = scene("report");
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
    await s.gate();
    const told = s.said().filter((body) => body.includes("left out a change of the base"));
    assert.equal(told.length, 1);
    assert.match(told[0] ?? "", /This stops nothing\./u);
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  it("does not notify from a path or a missing line, and the offered command still accepts", async () => {
    const path = "src/@octo-user/a.ts";
    const change: BaseChange = {
      ...{ what: "lost", merge: MERGE, path, found: 0, distinctive: 1 },
      missing: ["@octo-user kept"],
    };
    const blocked = scene("block", [change]);
    await blocked.gate();
    await blocked.notices();
    const notice = blocked.said().join("\n");
    assert.equal(notice.includes("@octo-user"), false);
    assert.ok(notice.includes(`@${"\u200B"}octo-user`));
    await blocked.accept();
    assert.equal((await blocked.gate()).job.outcome?.reason, "gate-pass");

    const reported = scene("report", [change]);
    assert.equal((await reported.gate()).job.outcome?.reason, "gate-pass");
    const remark = reported.said().join("\n");
    assert.equal(remark.includes("@octo-user"), false);
    assert.ok(remark.includes(`@${"\u200B"}octo-user`));
    assert.match(remark, /This stops nothing\./u);
  });

  it("one comment's lines for one merge are one acceptance, and the gate knows every path", async () => {
    const lost = (path: string): BaseChange => ({
      ...{ what: "lost", merge: MERGE, path, found: 0, distinctive: 1 },
      missing: ["keep this"],
    });
    const s = scene("block", [lost("src/a.ts"), lost("src/b.ts")]);
    await s.gate();
    const target = { kind: "pr" as const, ...s.pr.ref };
    s.h.clock.advance(60_000);
    const body = [
      `bot:accept-base-loss ${MERGE.slice(0, 12)} "src/a.ts" -- kept the first`,
      `bot:accept-base-loss ${MERGE} "src/b.ts" -- kept the second`,
    ].join("\n");
    const { id } = s.h.host.addComment(target, ALICE, body);
    await s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: id }, id));
    const rows = await s.h.effects.list(BASE_LOSS_ACCEPTED_EFFECT, {
      threadKey: s.h.threadKey(s.pr.ref),
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.detail?.["merge"], MERGE);
    assert.deepEqual(rows[0]?.detail?.["paths"], ["src/a.ts", "src/b.ts"]);
    assert.equal(rows[0]?.detail?.["reason"], "kept the first; kept the second");
    const told = s.said().join("\n");
    assert.match(told, /src\/a\.ts/u);
    assert.match(told, /src\/b\.ts/u);
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
  });

  it("all together with a path clears both the comparison and the file", async () => {
    const changes: BaseChange[] = [
      {
        ...{ what: "lost", merge: MERGE, path: "src/a.ts", found: 0, distinctive: 1 },
        missing: ["keep this"],
      },
      { what: "not-judged", merge: MERGE, because: "no-common-commit" },
    ];
    const s = scene("block", changes);
    await s.gate();
    const target = { kind: "pr" as const, ...s.pr.ref };
    s.h.clock.advance(60_000);
    const body = [
      `bot:accept-base-loss ${MERGE} all -- could not compare`,
      `bot:accept-base-loss ${MERGE} "src/a.ts" -- put the lines back`,
    ].join("\n");
    const { id } = s.h.host.addComment(target, ALICE, body);
    await s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: id }, id));
    const rows = await s.h.effects.list(BASE_LOSS_ACCEPTED_EFFECT, {
      threadKey: s.h.threadKey(s.pr.ref),
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.detail?.["whole"], true);
    assert.equal(rows[0]?.detail?.["files"], true);
    assert.deepEqual(rows[0]?.detail?.["paths"], ["src/a.ts"]);
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
  });

  it("two comments stay two records and together let the merge go on", async () => {
    const lost = (path: string): BaseChange => ({
      ...{ what: "lost", merge: MERGE, path, found: 0, distinctive: 1 },
      missing: ["keep this"],
    });
    const s = scene("block", [lost("src/a.ts"), lost("src/b.ts")]);
    const target = { kind: "pr" as const, ...s.pr.ref };
    const say = async (body: string): Promise<void> => {
      s.h.clock.advance(60_000);
      const { id } = s.h.host.addComment(target, ALICE, body);
      await s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: id }, id));
    };
    await say(`bot:accept-base-loss ${MERGE} "src/a.ts" -- the first comment`);
    await say(`bot:accept-base-loss ${MERGE} "src/b.ts" -- the second comment`);
    const rows = await s.h.effects.list(BASE_LOSS_ACCEPTED_EFFECT, {
      threadKey: s.h.threadKey(s.pr.ref),
    });
    assert.equal(rows.length, 2);
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
  });

  it("the word all does not clear a file named all, and naming that file does", async () => {
    const file: BaseChange = {
      ...{ what: "lost", merge: MERGE, path: "all", found: 0, distinctive: 1 },
      missing: ["keep this"],
    };
    const refused = scene("block", [file]);
    const target = { kind: "pr" as const, ...refused.pr.ref };
    refused.h.clock.advance(60_000);
    const { id } = refused.h.host.addComment(
      target,
      ALICE,
      `bot:accept-base-loss ${MERGE} all -- could not compare`,
    );
    await refused.h.run(refused.h.jobFor("comment", refused.pr.ref, { commentId: id }, id));
    assert.match((await refused.gate()).job.outcome?.reason ?? "", /^base-changes-lost-/u);

    const named = scene("block", [
      file,
      { what: "not-judged", merge: MERGE, because: "commit-gone" },
    ]);
    named.h.clock.advance(60_000);
    const both = [
      `bot:accept-base-loss ${MERGE} "all" -- the file`,
      `bot:accept-base-loss ${MERGE} all -- the comparison`,
    ].join("\n");
    const comment = named.h.host.addComment({ kind: "pr", ...named.pr.ref }, ALICE, both);
    await named.h.run(
      named.h.jobFor("comment", named.pr.ref, { commentId: comment.id }, comment.id),
    );
    const rows = await named.h.effects.list(BASE_LOSS_ACCEPTED_EFFECT, {
      threadKey: named.h.threadKey(named.pr.ref),
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.detail?.["files"], true);
    assert.deepEqual(rows[0]?.detail?.["paths"], ["all"]);
    assert.equal((await named.gate()).job.outcome?.reason, "gate-pass");
  });
});
