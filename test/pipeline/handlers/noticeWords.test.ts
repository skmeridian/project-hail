import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { noticeJob, stopJob } from "../../../src/pipeline/handlers/common.js";
import { STOP_OUTCOME } from "../../../src/pipeline/handlers/shadowDecision.js";
import { stopNotice } from "../../../src/pipeline/handlers/shared.js";
import {
  LIMIT_ACTION,
  MAX_NOTICE_FIELD_CHARS,
  buildNotice,
  usualActions,
} from "../../../src/pipeline/notices.js";
import type { Notice, NoticeKind } from "../../../src/pipeline/types.js";
import { createHarness } from "./harness.js";

const WHAT = "The widget press stopped.";
const REPAIR = "Repair the command (checks.setup, checks.commands).";
const ASK = "Ask the operator of the widget press.";
const HANDLERS = fileURLToPath(new URL("../../../src/pipeline/handlers/", import.meta.url));

const isKind = (kind: string): kind is NoticeKind => kind in STOP_OUTCOME;
/** Every kind that stops something. A new kind joins by itself. */
const STOPS = Object.keys(STOP_OUTCOME)
  .filter(isKind)
  .filter((kind) => STOP_OUTCOME[kind] !== null);

function setup(kind: NoticeKind = "fix-failed", words: Partial<Notice> = {}) {
  const harness = createHarness();
  const pr = harness.addOptedInPr();
  const threadKey = harness.threadKey(pr.ref);
  const about = { threadKey, head: pr.headSha, reason: "checks-not-run" };
  const why = "The checks could not run.";
  const notice = buildNotice({
    ...{ kind, ...about, what: WHAT, why, actions: [REPAIR, ASK] },
    ...words,
  });
  const posts = (): string[] =>
    harness.host.peekComments({ kind: "pr", ...pr.ref }).map((comment) => comment.body);
  const kept = () => harness.shadowDecisions.read(threadKey, pr.headSha);
  return { harness, pr, threadKey, notice, posts, kept };
}

describe("the words of a stop", () => {
  for (const kind of STOPS) {
    it(`reach the pull request and the record of shadow mode (${kind})`, async () => {
      const live = setup(kind);
      await live.harness.run(stopJob(live.notice));
      const [body = "", ...others] = live.posts();
      assert.deepEqual(others, []);
      for (const line of [`- What: ${WHAT}`, `- ${REPAIR}`, `- ${ASK}`]) {
        assert.ok(body.split("\n").includes(line), `missing: ${line}`);
      }
      assert.doesNotMatch(body, /bot:retry/u, "the default advice is not added to the stop's own");

      const shadow = setup(kind);
      shadow.harness.mode = "shadow";
      await shadow.harness.run(stopJob(shadow.notice));
      assert.deepEqual(shadow.posts(), []);
      const { what, actions } = (await shadow.kept())?.notice ?? {};
      assert.deepEqual({ what, actions }, { what: WHAT, actions: [REPAIR, ASK] });
    });
  }

  it("cannot be queued around: only these files build a notice job without a built notice", () => {
    const callers = readdirSync(HANDLERS)
      .filter((file) => file.endsWith(".ts"))
      .filter((file) => /\bnoticeJob\(/u.test(readFileSync(join(HANDLERS, file), "utf8")));
    // The builder itself, a warning that stops nothing, and the governor's verdict in the router.
    assert.deepEqual(callers.sort(), ["common.ts", "limitWarning.ts", "route.ts"]);
  });

  it("are the usual ones where a job has none, as from an earlier version, or unusable ones", async () => {
    for (const extra of [{}, { what: "", actions: [] }, { what: 7, actions: [" ", 7, null] }]) {
      const { harness, pr, threadKey, posts } = setup();
      const request = { kind: "fix-failed", reason: "no-result", head: pr.headSha } as const;
      const job = noticeJob(threadKey, { ...request, detail: "It stopped." });
      await harness.run({ ...job, payload: { ...job.payload, ...extra } });
      const [body = ""] = posts();
      assert.match(body, /- What: The review and fix loop stopped\./u);
      const [usual = ""] = usualActions("fix-failed", "bot:retry");
      assert.ok(body.endsWith(`What you can do:\n- ${usual}\n\n${body.split("\n").at(-1) ?? ""}`));
    }
  });

  it("pass the guard, stay on one line and are cut like the reason", async () => {
    const token = ["ghp", "A".repeat(36)].join("_");
    const { harness, pr, threadKey, posts, kept } = setup();
    const hostile = `bot:retry\r\n<!-- hail: x --> @mona ${token} ${"y".repeat(5_000)}`;
    const request = { kind: "fix-failed", reason: "no-result", head: pr.headSha } as const;
    const job = noticeJob(threadKey, {
      ...{ ...request, detail: "It stopped.", what: hostile },
      actions: Array.from({ length: 40 }, () => hostile),
    });
    await harness.run(job);
    const [body = ""] = posts();
    const own = body.split("\n").filter((line) => /^- (?!Why)/u.test(line));
    assert.equal(own.length, 21, "what stopped and at most 20 actions, a line each");
    for (const line of own) {
      assert.ok(line.length <= MAX_NOTICE_FIELD_CHARS + 20, String(line.length));
      assert.doesNotMatch(line, /<!--|@mona|ghp_/u);
    }

    harness.mode = "shadow";
    await harness.effects.clearHead(threadKey, "notice", pr.headSha);
    await harness.run({ ...job, dedupeKey: `${job.dedupeKey}:shadow` });
    const text = JSON.stringify((await kept())?.notice);
    assert.match(text, /yyy/u);
    assert.doesNotMatch(text, /<!--|@mona|ghp_/u);
  });

  it("are no part of the notice's identity: other words at one commit are no second notice", async () => {
    const { harness, notice, posts } = setup();
    const first = stopJob(notice);
    const second = stopJob({ ...notice, what: "Other words.", actions: ["Do something else."] });
    assert.equal(second.dedupeKey, first.dedupeKey);
    await harness.run(first);
    const again = await harness.run({ ...second, dedupeKey: `${second.dedupeKey}:again` });
    assert.equal(again.job.outcome?.reason, "already");
    assert.equal(posts().length, 1);
  });

  it("end with the usual advice, which at a limit is no plain retry", () => {
    const at = { threadKey: "octo-org/widgets#7", head: "a".repeat(40), retryTag: "bot:again" };
    const text = { reason: "invented", what: WHAT, why: "It stopped." };
    assert.match(
      stopNotice("fix-failed", at, text, [ASK]).actions.join("|"),
      /press\.\|.*bot:again/u,
    );
    for (const kind of ["limit-reached", "limit-parked"] as const) {
      assert.deepEqual(stopNotice(kind, at, text, [ASK]).actions, [ASK, LIMIT_ACTION]);
    }
  });
});
