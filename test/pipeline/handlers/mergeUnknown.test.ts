import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EffectRecord } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import { MERGE_NOT_RETRIED_EFFECT } from "../../../src/pipeline/handlers/command.js";
import { SHADOW_FLAG } from "../../../src/pipeline/handlers/effect.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  merge(): Promise<RunReport>;
  /** A maintainer's retry command. */
  retry(): Promise<RunReport>;
  /** How many merges left for the code host. */
  sent(): number;
  row(suffix?: string): Promise<EffectRecord | null>;
}

function scene(): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  const clear = () => h.store.supersedeQueued(key, "test");
  return {
    h,
    pr,
    key,
    merge: async () => {
      await clear();
      return h.run(
        h.jobFor("run.merge", pr.ref, { headSha: pr.headSha, execute: true }, "execute"),
      );
    },
    retry: async () => {
      if ((await h.optIns.get(key)) === null) await h.run(h.jobFor("pr.labeled", pr.ref));
      await clear();
      h.clock.advance(60_000);
      const comment = h.host.addComment({ kind: "pr", ...pr.ref }, MONA, "bot:retry");
      return h.run(h.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id));
    },
    sent: () => h.host.writes().filter((call) => call.op === "prs.merge").length,
    row: (suffix = "") => h.effects.get(key, MERGE_EFFECT, `${pr.headSha}${suffix}`),
  };
}

/**
 * Makes the next merge call leave for the code host without an answer, and
 * the read after it fail. From the moment the attempt is on record the mode
 * answers `modes` in turn, then the last one: first the executor's own
 * check, then the write guard.
 */
function unanswered(s: Scene, from: WriteMode, modes: readonly WriteMode[]): void {
  const { effects, host } = s.h;
  host.fail("prs.merge", "transient", { times: 1 });
  let mode = from;
  let left: WriteMode[] = [];
  Object.defineProperty(s.h, "mode", {
    configurable: true,
    get: () => (mode = left.shift() ?? mode),
    set: (value: WriteMode) => {
      left = [];
      mode = value;
    },
  });
  const mark = effects.markAttempted.bind(effects);
  effects.markAttempted = async (...args) => {
    const marked = await mark(...args);
    if (args[1] === MERGE_EFFECT) {
      effects.markAttempted = mark;
      left = [...modes];
      host.fail("prs.get", "transient", { times: 1 });
    }
    return marked;
  };
}

/** Runs the merge of this head again and again, in both modes, while reads fail and while they say "open". */
async function insist(s: Scene, sent = 1): Promise<void> {
  for (const mode of ["live", "shadow", "live", "live", "live"] as const) {
    s.h.mode = mode;
    s.h.host.fail("prs.get", "transient", { times: 1 });
    await s.merge();
    await s.merge();
  }
  assert.equal(s.h.host.peekPr(s.pr.ref).state, "open");
  assert.equal(s.sent(), sent, "the merge is never sent again");
}

describe("run.merge handler: a call with an unknown outcome", () => {
  it("an attempt that a shadow plan left open is found by a live job under the same key", async () => {
    const s = scene();
    s.h.mode = "shadow";
    const { effects } = s.h;
    const mark = effects.markAttempted.bind(effects);
    // The host dies between the record of the attempt and the call.
    effects.markAttempted = async (...args) => {
      await mark(...args);
      effects.markAttempted = mark;
      throw new Error("the host died");
    };
    await s.merge();
    const row = await s.row();
    assert.deepEqual([row?.state, row?.detail?.[SHADOW_FLAG]], ["attempted", undefined]);
    await insist(s, 0);
    assert.equal((await s.row())?.state, "attempted");
    assert.equal(await s.row(":live"), null);

    await s.retry();
    assert.equal((await s.row())?.state, "attempted", "a retry does not clear it");
    await insist(s, 0);
  });

  it("with a held-back row from an earlier pass, shadow makes no call and live keeps its attempt under the live key", async () => {
    const s = scene();
    s.h.mode = "shadow";
    assert.equal((await s.merge()).job.outcome?.reason, "merge-shadowed");
    // Shadow again, about to turn live inside a call: the row stands, so there is no call to turn.
    const calls = s.h.host.callsTo("prs.merge").length;
    let attempts = 0;
    const { effects } = s.h;
    const mark = effects.markAttempted.bind(effects);
    effects.markAttempted = (...args) => {
      attempts += 1;
      s.h.mode = "live";
      return mark(...args);
    };
    assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
    assert.deepEqual([attempts, s.h.host.callsTo("prs.merge").length], [0, calls]);
    effects.markAttempted = mark;

    unanswered(s, "live", ["live"]);
    await s.merge();
    assert.equal(s.sent(), 1);
    assert.equal((await s.row())?.detail?.[SHADOW_FLAG], true);
    assert.equal((await s.row(":live"))?.state, "attempted");
    s.h.mode = "shadow";
    const read = await s.merge();
    assert.equal(read.job.outcome?.reason, "merge-unconfirmed", "shadow settles it by reading");
    await insist(s);

    for (const mode of ["live", "shadow"] as const) {
      s.h.mode = mode;
      const { queued } = await s.retry();
      assert.deepEqual(queued, [], `a retry in ${mode} mode starts nothing`);
      assert.equal((await s.row(":live"))?.state, "attempted");
    }
    const answers = s.h.effects.all().filter((row) => row.kind === MERGE_NOT_RETRIED_EFFECT);
    assert.equal(answers.length, 2, "both retries are answered");
    await insist(s);
  });
});
