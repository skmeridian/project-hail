import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import type { BaseChange } from "../../../src/pipeline/gate/inputs.js";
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
async function scene(mode: "block" | "report"): Promise<Scene> {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.gateConfig = { ...h.gateConfig, lostBaseChanges: mode };
  assert.ok(h.settings);
  h.settings = { ...h.settings, lostBaseChanges: mode };
  const { facts } = h.stage;
  const scans = async (pr: PullRequest) => ({
    ...(await facts.scans(pr)),
    "base-changes": { head: pr.headSha, outcome: "blocked", baseChanges: [LOST] } as const,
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
      const offered = /`(bot:accept-base-loss [^`]+)`/u.exec(said().join("\n"))?.[1];
      const body = (
        offered ?? `bot:accept-base-loss ${MERGE} ${JSON.stringify(PATH)} -- the reason in words`
      ).replace("the reason in words", "the widget was rewritten");
      const { id } = h.host.addComment(target, ALICE, body);
      await h.run(h.jobFor("comment", pr.ref, { commentId: id }, id));
    },
    sent: () => h.host.callsTo("merge.merge").length,
  };
}

describe("a change of the base that a merge lost, from the gate to the merge", () => {
  it("stops with one notice, whose command, pasted with a reason, lets the merge go on", async () => {
    const s = await scene("block");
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
    const s = await scene("block");
    assert.notEqual((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(s.sent(), 0);
    await s.accept();
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  it("with `report` says it once and merges", async () => {
    const s = await scene("report");
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
    await s.gate();
    const told = s.said().filter((body) => body.includes("left out a change of the base"));
    assert.equal(told.length, 1);
    assert.match(told[0] ?? "", /This stops nothing\./u);
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });
});
