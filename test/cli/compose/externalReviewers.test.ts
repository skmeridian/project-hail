import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { composeExternalReviewers } from "../../../src/cli/compose/externalReviewers.js";
import { composeGateStep } from "../../../src/cli/compose/gateStep.js";
import { toMergeConfig } from "../../../src/cli/compose/loop.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import type { Db } from "../../../src/core/db.js";
import type { ExternalReviewer, PrActivity } from "../../../src/reviewers/types.js";
import { createStageHarness } from "../../pipeline/handlers/stageHarness.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import {
  HEAD,
  OLD,
  activity,
  at,
  comment,
  recordingContext,
  review,
} from "../../reviewers/helpers.js";

const SLUG = "octo-org/widgets";
const HELPER = "review-helper[bot]";
const SERVICE: Raw = {
  type: "comment-pattern",
  accounts: ["9001"],
  approve_pattern: "^No issues found",
  changes_pattern: "^Found [0-9]+ issues?",
  decline_pattern: "^Usage limit",
  summon_comment: "@review-helper review {head}",
};

/** The hosted service's settings, one left out. */
const without = (setting: string): Raw =>
  Object.fromEntries(Object.entries(SERVICE).filter(([name]) => name !== setting));

function setup(reviewers: Readonly<Record<string, Raw>>, repo: Raw = {}) {
  const external_review = { reviewers: Object.keys(reviewers) };
  const config = parseConfig(
    minimal({ repos: { [SLUG]: { external_review, ...repo } }, reviewers }),
  );
  const found = configFor(config, SLUG);
  assert.ok(found);
  return { config, repo: found, of: () => composeExternalReviewers(config)(found) };
}

function reviewerOf(entry: Raw): ExternalReviewer {
  const built = setup({ second: entry }).of()?.reviewers.get("second");
  assert.ok(built);
  return built;
}

const verdict = (reviewer: ExternalReviewer, parts: Partial<PrActivity>): string =>
  reviewer.verdictAt(activity(parts), HEAD, null).kind;

const MINUTE = 60_000;
const unused = (): never => assert.fail("the database was used");
const NO_DB: Db = { query: unused, transaction: unused, retry: unused, close: unused };

describe("composeExternalReviewers", () => {
  it("carries a pull request through the external step to the gate", async () => {
    const { config } = setup({ second: SERVICE }, { review: { internal: "off" } });
    // The composed chain, predicates and gate settings; the facts beside the review are the harness's.
    const h = createStageHarness({ stages: { internal: "off", external: "required" } }, (base) => {
      const { forges, clock } = base.deps;
      const { externalReview, gateFor } = composeGateStep({ config, forges, clock, db: NO_DB });
      return { externalReview, gateFor };
    });
    const pr = h.addOptedInPr();
    const run = () => h.run(h.jobFor("run.external-review", pr.ref, { headSha: pr.headSha }));
    let looks = 0;
    const gate = async () => {
      await h.store.supersedeQueued(h.threadKey(pr.ref), "test", ["run.merge", "run.notice"]);
      looks += 1;
      const job = h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }, `look-${String(looks)}`);
      return (await h.run(job)).job.outcome?.reason;
    };
    assert.equal((await run()).job.outcome?.reason, "external-waiting");
    const target = { kind: "pr", ...pr.ref } as const;
    const [asked, ...more] = h.host.peekComments(target).map((posted) => posted.body);
    assert.ok(asked?.startsWith(`@review-helper review ${pr.headSha}`), asked);
    assert.deepEqual(more, []);
    assert.notEqual(await gate(), "gate-pass", "the gate waits for the answer");
    h.clock.advance(MINUTE);
    const helper = { login: HELPER, id: "9001", isBot: true };
    h.host.addComment(target, helper, `No issues found in ${pr.headSha}.`);
    const { job, queued } = await run();
    assert.equal(job.outcome?.reason, "external-approved");
    assert.deepEqual(
      queued.map((next) => next.kind),
      ["run.merge"],
    );
    const [row] = await h.verdicts.history(h.threadKey(pr.ref));
    assert.deepEqual([row?.source, row?.verdict, row?.headSha], ["second", "pass", pr.headSha]);
    assert.equal(await gate(), "gate-pass");

    h.host.pushHead(pr.ref);
    assert.notEqual(await gate(), "gate-pass", "the answer was for the earlier commit");
  });

  it("answers null for a stage that is off, and builds nothing for it", () => {
    // Refused when it is built: this pattern is longer than a reviewer may have.
    const broken = { ...SERVICE, approve_pattern: "a".repeat(501) };
    assert.equal(setup({ second: broken }, { review: { external: "off" } }).of(), null);
    assert.throws(setup({ second: broken }).of, (error: unknown) => {
      assert.ok(error instanceof ComposeError);
      assert.match(error.message, /octo-org\/widgets.*"second".*approved\.match/u);
      assert.ok(!error.message.includes("aaaa"), "no configured value is repeated");
      return true;
    });
  });

  it("refuses an agent reviewer when the file is read, naming the setting", () => {
    // The worker and `hail config check` read the file the same way, so neither waits for one in silence.
    assert.throws(() => setup({ second: { type: "agent", agent: "claude" } }), {
      name: "ConfigError",
      message: /reviewers\.second\.type/u,
    });
  });

  it("carries the chain and waits exactly as long as the merge gate does", () => {
    const quorum = { reviewers: ["one", "two"], mode: "quorum", quorum: 2 };
    const s = setup(
      {
        one: { ...SERVICE, silence: "20m", max_summons_per_head: 2 },
        two: { ...SERVICE, silence: "5m" },
      },
      { external_review: quorum },
    );
    const built = s.of();
    assert.deepEqual(built?.chain, { mode: "quorum", quorum: 2, reviewers: ["one", "two"] });
    assert.deepEqual(built.reviewers.ids(), ["one", "two"]);
    assert.equal(built.waitMs, 40 * MINUTE);
    assert.equal(toMergeConfig(s.config, s.repo, new Date(at(0))).externalWaitMs, built.waitMs);
  });

  it("asks with the head in place of {head}, once", async () => {
    const { context, calls } = recordingContext();
    await reviewerOf(SERVICE).summon(context);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.value.startsWith(`@review-helper review ${HEAD}\n`), calls[0]?.value);
    const plain = recordingContext();
    await reviewerOf({ ...SERVICE, summon_marker: "none" }).summon(plain.context);
    assert.deepEqual(plain.calls, [
      { kind: "comment", value: `@review-helper review ${HEAD}`, as: "bot" },
    ]);
  });

  it("never asks a service that is given no request to post", async () => {
    const reviewer = reviewerOf(without("summon_comment"));
    assert.equal(reviewer.policy.autoReviewsOnPush, true);
    const { context, calls } = recordingContext();
    await reviewer.summon(context);
    assert.deepEqual(calls, []);
  });

  it("counts a written approval only for the commit it names", () => {
    const reviewer = reviewerOf(SERVICE);
    const says = (body: string, login = HELPER) =>
      verdict(reviewer, { comments: [comment(login, body, 5)] });
    assert.equal(says(`No issues found in ${HEAD.slice(0, 10)}.`), "approved");
    assert.equal(says(`No issues found in ${OLD}.`), "declined");
    assert.equal(says("No issues found."), "declined", "it names no commit");
    assert.equal(says("No issues found in run 1234567."), "declined", "a number is not the head");
    assert.equal(says(`No issues found in ${HEAD}.`, "mallory"), "none", "another account");
    assert.equal(says("Found 2 issues."), "changes");
    assert.equal(says("Usage limit reached."), "declined");
    const inReview = (commit: string) =>
      verdict(reviewer, {
        reviews: [review(HELPER, "commented", 5, { body: "No issues found.", commit })],
      });
    assert.equal(inReview(HEAD), "approved", "the code host says which commit was reviewed");
    assert.equal(inReview(OLD), "declined");
  });

  it("a service without an approve_pattern raises findings and never approves", () => {
    const mute = without("approve_pattern");
    const comments = [comment(HELPER, `No issues found in ${HEAD}.`, 5)];
    assert.equal(verdict(reviewerOf(mute), { comments }), "declined");
    assert.equal(
      verdict(reviewerOf(mute), { comments: [comment(HELPER, "Found 1 issue.", 5)] }),
      "changes",
    );
  });

  it("reads native approvals of the listed account, whether it is a person or a bot", () => {
    for (const [id, login] of [
      ["101", "alice"],
      ["9001", HELPER],
    ] as const) {
      const reviewer = reviewerOf({ type: "native-review", accounts: [{ id, login }] });
      const by = (who: string, commit: string) =>
        verdict(reviewer, { reviews: [review(who, "approved", 5, { commit })] });
      assert.equal(by(login, HEAD), "approved");
      assert.notEqual(by(login, OLD), "approved");
      assert.notEqual(by("bob", HEAD), "approved");
    }
  });

  it("reads a check from its one producer and never asks for it", async () => {
    const reviewer = reviewerOf({ type: "status-check", check: "review", source: "app:77" });
    const check = (sourceId: string) => ({
      name: "review",
      status: "completed" as const,
      conclusion: "success" as const,
      headSha: HEAD,
      sourceId,
    });
    assert.equal(verdict(reviewer, { checks: [check("app:77")] }), "approved");
    assert.notEqual(verdict(reviewer, { checks: [check("app:78")] }), "approved");
    const { context, calls } = recordingContext();
    await reviewer.summon(context);
    assert.deepEqual(calls, []);
  });
});
