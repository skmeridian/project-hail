import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { SHADOW_FLAG } from "../../../src/pipeline/handlers/effect.js";
import { BRANCH_DELETE_EFFECT } from "../../../src/pipeline/handlers/mergeAfter.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  merge(): Promise<RunReport>;
  sent(op: string): number;
}

/** @param consentRead Called after each consent read, with the harness. */
function scene(consentRead: (h: StageHarness) => void = () => undefined): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } }, (own) => {
    const { readConsent } = own.deps;
    return {
      readConsent: async (...args: Parameters<typeof readConsent>) => {
        const consent = await readConsent(...args);
        consentRead(own);
        return consent;
      },
    };
  });
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  return {
    h,
    pr,
    key,
    merge: async () => {
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      return h.run(
        h.jobFor("run.merge", pr.ref, { headSha: pr.headSha, execute: true }, "execute"),
      );
    },
    sent: (op) => h.host.writes().filter((call) => call.op === op).length,
  };
}

type Turn = (s: Scene, turn: () => void) => void;

/** Calls `turn` before or after the ledger confirms a row of `kind`. */
const aroundConfirm =
  (kind: string, when: "before" | "after"): Turn =>
  (s, turn) => {
    const { effects } = s.h;
    const confirm = effects.confirm.bind(effects);
    effects.confirm = async (...args) => {
      if (args[1] === kind && when === "before") turn();
      await confirm(...args);
      if (args[1] === kind && when === "after") turn();
    };
  };

/** Calls `turn` when the waits of the thread are dropped: the first step after the record. */
const whenWaitsClear: Turn = (s, turn) => {
  const { waits } = s.h;
  const clear = waits.clear.bind(waits);
  waits.clear = async (...args) => {
    const cleared = await clear(...args);
    turn();
    return cleared;
  };
};

/** Calls `turn` when the deletion of the branch is about to be recorded. */
const beforeDeletion: Turn = (s, turn) => {
  const { effects } = s.h;
  const reserve = effects.reserve.bind(effects);
  effects.reserve = (...args) => {
    if (args[1] === BRANCH_DELETE_EFFECT) turn();
    return reserve(...args);
  };
};

/** Every moment between the held-back call and the end of the job. */
const MOMENTS: Readonly<Record<string, Turn>> = {
  "before the merge is recorded": aroundConfirm(MERGE_EFFECT, "before"),
  "after the merge is recorded": aroundConfirm(MERGE_EFFECT, "after"),
  "when the thread is ended": whenWaitsClear,
  "before the deletion": beforeDeletion,
  "after the deletion is recorded": aroundConfirm(BRANCH_DELETE_EFFECT, "after"),
};

describe("run.merge handler: the mode changes after a held-back merge", () => {
  for (const to of ["live", "off"] as const) {
    for (const [moment, hook] of Object.entries(MOMENTS)) {
      it(`shadow to ${to} ${moment}: nothing is sent, every row is flagged, and the merge is made once later`, async () => {
        const s = scene();
        s.h.mode = "shadow";
        let turned = false;
        hook(s, () => {
          if (!turned) s.h.mode = to;
          turned = true;
        });
        const { job } = await s.merge();
        assert.ok(turned, "the moment was reached");
        assert.equal(job.state, "queued", "the job plans again");
        assert.deepEqual(s.h.host.writes(), []);
        assert.equal(s.h.host.peekPr(s.pr.ref).state, "open");
        for (const kind of [MERGE_EFFECT, BRANCH_DELETE_EFFECT]) {
          const row = await s.h.effects.get(s.key, kind, s.pr.headSha);
          if (row !== null) assert.equal(row.detail?.[SHADOW_FLAG], true, kind);
          assert.equal(await s.h.effects.get(s.key, kind, `${s.pr.headSha}:live`), null);
        }

        s.h.mode = "live";
        assert.equal((await s.merge()).job.outcome?.reason, "merged");
        assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
        assert.equal(s.sent("prs.merge"), 1);
        assert.equal(s.sent("repo.deleteBranch"), 1);
      });
    }
  }

  it("keeps the waits of the pull request when the mode changed before the thread was ended", async () => {
    const s = scene();
    s.h.mode = "shadow";
    let cleared = 0;
    whenWaitsClear(s, () => (cleared += 1));
    aroundConfirm(MERGE_EFFECT, "after")(s, () => (s.h.mode = "live"));
    await s.merge();
    assert.equal(cleared, 0);
  });

  it("a job that stopped after the record ends the thread as held back, never as merged", async () => {
    const s = scene();
    s.h.mode = "shadow";
    let stops = 1;
    whenWaitsClear(s, () => {
      if (stops > 0) {
        stops -= 1;
        throw new Error("store down");
      }
    });
    await s.merge();
    assert.equal(await s.h.effects.get(s.key, BRANCH_DELETE_EFFECT, s.pr.headSha), null);
    assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
    const row = await s.h.effects.get(s.key, BRANCH_DELETE_EFFECT, s.pr.headSha);
    assert.equal(row?.detail?.[SHADOW_FLAG], true);
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("a notice withheld while writes are off stays flagged when they are switched on meanwhile", async () => {
    const s = scene();
    s.h.mode = "off";
    const { queued } = await s.merge();
    const notice = queued.find((job) => job.kind === "run.notice");
    assert.ok(notice);
    const get = s.h.effects.get.bind(s.h.effects);
    s.h.effects.get = async (...args) => {
      const row = await get(...args);
      if (args[1] === TERMINAL_NOTICE_EFFECT) s.h.mode = "live";
      return row;
    };
    await s.h.store.supersedeQueued(s.key, "test", ["run.notice"]);
    await s.h.run(s.h.jobFor("run.notice", s.pr.ref, { ...notice.payload }, "told"));
    assert.equal(s.h.mode, "live");
    const row = await get(s.key, TERMINAL_NOTICE_EFFECT, s.pr.headSha);
    assert.equal(row?.detail?.[SHADOW_FLAG], true, "nobody was told");
    assert.deepEqual(s.h.host.writes(), []);
  });
});

describe("run.merge handler: the branch of an open pull request", () => {
  for (const mode of ["live", "shadow"] as const) {
    it(`is never deleted in ${mode} mode, even when the ledger says it was merged`, async () => {
      const s = scene();
      s.h.mode = mode;
      const { headSha } = s.pr;
      await s.h.effects.reserve(s.key, MERGE_EFFECT, headSha, headSha);
      await s.h.effects.confirm(s.key, MERGE_EFFECT, headSha, { mode: "direct", state: "merged" });
      assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
      assert.deepEqual(s.h.host.writes(), []);
      assert.equal(await s.h.effects.get(s.key, BRANCH_DELETE_EFFECT, headSha), null);
    });
  }

  it("is kept when the last read fails, or consent was withdrawn after the merge", async () => {
    const unread = scene();
    whenWaitsClear(unread, () => unread.h.host.fail("prs.get", "forbidden"));
    const withdrawn = scene();
    whenWaitsClear(withdrawn, () => withdrawn.h.host.editPr(withdrawn.pr.ref, { labels: [] }));
    for (const s of [unread, withdrawn]) {
      await s.merge();
      assert.equal(s.sent("prs.merge"), 1);
      assert.equal(s.sent("repo.deleteBranch"), 0);
    }
  });

  it("is kept when the pull request no longer reads as merged directly before the deletion", async () => {
    let ending = false;
    let turned = false;
    const s = scene((h) => {
      if (!ending) return;
      // Consent is read after the first read of the ending and right before the last one.
      h.host.editPr(s.pr.ref, { state: "open" });
      turned = true;
    });
    whenWaitsClear(s, () => (ending = true));
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
    assert.ok(turned);
    assert.equal(s.sent("repo.deleteBranch"), 0);
  });
});
