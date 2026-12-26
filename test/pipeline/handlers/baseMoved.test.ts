// A change of the base branch voids the approvals people gave before it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ApprovalRecord } from "../../../src/forge/types.js";
import { afterMove, baseMove, noteMove } from "../../../src/pipeline/handlers/baseMoved.js";
import { readable } from "../../../src/pipeline/types.js";
import type { HostRules } from "../../../src/pipeline/gate/inputs.js";
import { createStageHarness } from "./stageHarness.js";

const MINUTE = 60_000;
const PERSON = { login: "octo-reviewer", id: "4711", isBot: false };

/** A pull request into a branch where the code host requires an approval by a person. */
function scene(mayBypass: boolean) {
  const h = createStageHarness({
    stages: { internal: "off", external: "off" },
    host: { mayApprove: [PERSON.id] },
  });
  const terms = { approvals: 1, extraForBotAuthor: false, codeOwners: false };
  const pr = h.addOptedInPr();
  h.world.baseBranches = ["release"];
  h.world.hostRules = {
    ...{ state: "read", hidden: null, unsigned: null },
    sources: [
      {
        ...{ rules: [], mayBypass, confirmable: true },
        terms: { ...terms, methods: null, queue: false, signed: false },
      },
    ],
    lastPusher: { ok: true, value: pr.author },
  } satisfies HostRules;
  const key = h.threadKey(pr.ref);
  const at = (minutes: number) => h.clock.advance(minutes * MINUTE);
  return {
    ...{ h, pr, key },
    event: async () => {
      await h.store.supersedeQueued(key, "test");
      await h.run(h.jobFor("pr.edited", pr.ref));
      await h.store.supersedeQueued(key, "test");
    },
    approve: () => {
      at(1);
      h.host.addReview(pr.ref, { author: PERSON, state: "approved", commit: pr.headSha });
      at(1);
    },
    retarget: (baseBranch: string) => {
      h.host.editPr(pr.ref, { baseBranch });
      at(1);
    },
    gate: async () => {
      await h.store.supersedeQueued(key, "test");
      await h.waits.clear(key);
      const payload = { headSha: h.host.peekPr(pr.ref).headSha };
      const { job, queued } = await h.run(h.jobFor("run.merge", pr.ref, payload));
      const told = queued.filter(({ kind }) => kind === "run.notice").map((one) => one.payload);
      return { reason: job.outcome?.reason, told };
    },
  };
}

describe("an approval by a person, after the base branch changed", () => {
  for (const mayBypass of [false, true]) {
    it(`does not count, and people are told once why (bypass: ${String(mayBypass)})`, async () => {
      const s = scene(mayBypass);
      await s.event();
      s.approve();
      assert.equal((await s.gate()).reason, "gate-pass");

      s.retarget("release");
      const unseen = await s.gate();
      assert.equal(unseen.reason, "approvals-missing", "also before anybody noted the change");
      assert.deepEqual(unseen.told, [], "the thread starts over first");

      await s.event();
      const { reason, told } = await s.gate();
      assert.equal(reason, "approvals-missing");
      assert.equal(told.length, 1);
      assert.match(
        JSON.stringify(told),
        /changed from `main` to `release` after the approval\. Please approve again\./u,
      );

      s.approve();
      assert.equal((await s.gate()).reason, "gate-pass", "a new approval counts");
    });
  }

  it("stays void at a later commit", async () => {
    const s = scene(false);
    await s.event();
    s.approve();
    s.retarget("release");
    await s.event();
    s.h.host.pushHead(s.pr.ref);
    await s.event();
    assert.equal((await s.gate()).reason, "approvals-missing");
  });
});

it("a request for changes stays, and only what is newer than the change counts", async () => {
  const s = scene(false);
  const { deps } = s.h;
  const record = (id: string, state: ApprovalRecord["state"], minute: number): ApprovalRecord => ({
    ...{ approver: { ...PERSON, id }, state },
    at: new Date(minute * MINUTE).toISOString(),
  });
  const approval = readable({
    state: "changes_requested" as const,
    approvers: [
      record("1", "approved", 4),
      record("2", "approved", 5),
      record("3", "approved", 6),
      record("4", "changes_requested", 1),
      { ...record("5", "approved", 9), at: "" },
    ],
  });
  await noteMove(deps, s.key, { baseBranch: "main", updatedAt: "" });
  assert.equal(await baseMove(deps, s.key, { baseBranch: "main", updatedAt: "" }), null);
  const updatedAt = new Date(5 * MINUTE).toISOString();
  const move = await baseMove(deps, s.key, { baseBranch: "release", updatedAt });
  const after = afterMove(approval, move);
  assert.deepEqual(
    after.approval.ok && after.approval.value.approvers.map(({ approver }) => approver.id),
    ["3", "4"],
  );
  assert.equal(after.voided?.before, approval.ok ? approval.value : null);
  assert.deepEqual(afterMove(approval, null), { approval });
});
