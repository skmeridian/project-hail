import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { composeExternalReviewers } from "../../../src/cli/compose/externalReviewers.js";
import { composeGateStep } from "../../../src/cli/compose/gateStep.js";
import { toMergeConfig } from "../../../src/cli/compose/loop.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import type { Db } from "../../../src/core/db.js";
import { createCommentSummonedReviewer } from "../../../src/reviewers/commentSummoned.js";
import type { ExternalReviewer, PrActivity } from "../../../src/reviewers/types.js";
import { createStageHarness } from "../../pipeline/handlers/stageHarness.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { MemoryMergeLine } from "../../fakes/memoryMergeLine.js";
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
  commit_pattern: "^Reviewed commit:\\s*([0-9a-f]{7,40})",
  changes_pattern: "^Found [0-9]+ issues?",
  decline_pattern: "^Usage limit",
  summon_comment: "@review-helper review {head}",
};

/** A permalink to an earlier commit, as a reviewer may quote it. */
const LINK = `https://forge.example/octo-org/widgets/blob/${OLD}/src/widget.ts#L4`;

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
  return { config, repo: found, of: () => composeExternalReviewers(config, "PROMPT")(found) };
}

function reviewerOf(entry: Raw): ExternalReviewer {
  const built = setup({ second: entry }).of()?.reviewers.get("second");
  assert.ok(built);
  return built;
}

const verdict = (reviewer: ExternalReviewer, parts: Partial<PrActivity>): string =>
  reviewer.verdictAt(activity(parts), HEAD, null).kind;

const MINUTE = 60_000;
const unused = (): never => assert.fail("only the reviewers and the gate settings are used here");
const NO_DB: Db = { query: unused, transaction: unused, retry: unused, close: unused };

describe("composeExternalReviewers", () => {
  it("carries a pull request through the external step to the gate", async () => {
    const { config } = setup({ second: SERVICE }, { review: { internal: "off" } });
    // The composed chain, predicates and gate settings; the facts beside the review are the harness's.
    const h = createStageHarness({ stages: { internal: "off", external: "required" } }, (base) => {
      const { forges, clock, log } = base.deps;
      const elsewhere = {
        scans: { scans: unused, runScans: unused },
        runtimeConfig: { get: unused },
        registry: { spans: () => [] },
        effects: { get: unused },
        mergeLine: new MemoryMergeLine(clock),
        reviewerTemplate: "PROMPT",
      };
      const input = { config, forges, clock, log, db: NO_DB, ...elsewhere };
      const { externalReview, gateFor } = composeGateStep(input);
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
    h.host.addComment(target, helper, `No issues found.\nReviewed commit: ${pr.headSha}`);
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

  it("takes no approval from a text that somebody else changed, and says why", async () => {
    const helper = { login: HELPER, id: "9001", isBot: true };
    const writer = { login: "bob", id: "2002" };
    const scene = async () => {
      const h = createStageHarness({ stages: { internal: "off", external: "required" } });
      h.setup = setup({ second: SERVICE }).of();
      const pr = h.addOptedInPr();
      const run = () => h.run(h.jobFor("run.external-review", pr.ref, { headSha: pr.headSha }));
      await run();
      h.clock.advance(MINUTE);
      const target = { kind: "pr", ...pr.ref } as const;
      return { h, pr, target, ends: async () => (await run()).job.outcome };
    };
    const changed = "somebody else changed the reviewer's approval";
    const approval = (sha: string) => `No issues found.\nReviewed commit: ${sha}`;
    for (const [editor, counts] of [
      [writer, false],
      [helper, true],
    ] as const) {
      const byComment = await scene();
      const { id } = byComment.h.host.addComment(byComment.target, helper, "Hello.");
      const body = approval(byComment.pr.headSha);
      byComment.h.host.editComment(byComment.target, id, { body, editor });
      const byReview = await scene();
      const { ref, headSha } = byReview.pr;
      const review = byReview.h.host.addReview(ref, { author: helper, state: "commented" });
      byReview.h.host.editReview(ref, review.id, {
        ...{ body: approval(headSha), edited: true, lastEditor: editor },
      });
      for (const { ends, h } of [byComment, byReview]) {
        const outcome = await ends();
        assert.equal(outcome?.reason === "external-approved", counts);
        const passed = (await h.verdicts.history(h.threadKey(ref))).length;
        assert.equal(passed, counts ? 1 : 0);
        const why = JSON.stringify(
          h.log.events.filter(({ name }) => name === "external.uncounted"),
        );
        assert.equal(why.includes(changed), !counts, why);
      }
    }
  });

  it("does not count an approval by time after the head went away and came back", async () => {
    const h = createStageHarness({ stages: { internal: "off", external: "required" } });
    const service = { ...without("commit_pattern"), allow_time_bound_approval: true };
    h.setup = setup({ second: service }).of();
    const pr = h.addOptedInPr();
    const run = (headSha: string) => h.run(h.jobFor("run.external-review", pr.ref, { headSha }));
    const first = pr.headSha;
    await run(first);
    h.clock.advance(MINUTE);
    h.host.pushHead(pr.ref, OLD);
    h.clock.advance(MINUTE);
    const helper = { login: HELPER, id: "9001", isBot: true };
    h.host.addComment({ kind: "pr", ...pr.ref }, helper, "No issues found.");
    h.clock.advance(MINUTE);
    h.host.pushHead(pr.ref, first);
    assert.notEqual((await run(first)).job.outcome?.reason, "external-approved");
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

  it("builds an agent reviewer together with how its agent is run", () => {
    const local = { type: "agent", agents: ["helper"] };
    const built = setup({ second: SERVICE, local }).of();
    assert.deepEqual(built?.reviewers.ids(), ["second", "local"]);
    assert.deepEqual(
      [...(built.agents ?? [])].map(([id]) => id),
      ["local"],
    );
    const { template, assignment } = built.agents?.get("local")?.role ?? {};
    assert.deepEqual([template, assignment?.runners], ["PROMPT", ["helper"]]);
    assert.equal(setup({ second: SERVICE }).of()?.agents, undefined);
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

  it("carries whether the reviewers take turns", () => {
    const turns = { reviewers: ["one", "two"], rotate_every_rounds: 2 };
    const s = setup({ one: SERVICE, two: SERVICE }, { external_review: turns });
    assert.equal(s.of()?.rotateEveryRounds, 2);
  });

  it("asks with the head in place of {head}, once", async () => {
    const { context, calls } = recordingContext();
    await reviewerOf(SERVICE).summon(context);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.value.startsWith(`@review-helper review ${HEAD}\n`), calls[0]?.value);
    const other = recordingContext();
    await reviewerOf({ ...SERVICE, summon_comment: "@review-helper review {head_sha}" }).summon(
      other.context,
    );
    assert.equal(other.calls[0]?.value, calls[0]?.value, "both spellings name the head");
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

  it("counts a written approval only for the commit the reviewer says it reviewed", () => {
    const reviewer = reviewerOf(SERVICE);
    const says = (body: string, login = HELPER) =>
      verdict(reviewer, { comments: [comment(login, body, 5)] });
    const clean = (sha: string) => `No issues found.\nReviewed commit: ${sha}`;
    assert.equal(says(clean(HEAD.slice(0, 10))), "approved");
    assert.equal(says(`${clean(HEAD)}\nSee also ${LINK}`), "approved", "a link changes nothing");
    assert.equal(says(clean(OLD)), "declined");
    assert.equal(says(`${clean(OLD)}\nReviewed commit: ${HEAD}`), "declined", "two commits");
    assert.equal(says(`No issues found in ${HEAD}.`), "declined", "not the reviewer's wording");
    assert.equal(says(clean(HEAD), "mallory"), "none", "another account");
    assert.equal(says("Found 2 issues."), "changes");
    assert.equal(says("Usage limit reached."), "declined");
    const inReview = (commit: string) =>
      verdict(reviewer, {
        reviews: [review(HELPER, "commented", 5, { body: "No issues found.", commit })],
      });
    assert.equal(inReview(HEAD), "approved", "the code host says which commit was reviewed");
    assert.equal(inReview(OLD), "declined");
  });

  it("a finding after an approval stands, whatever it links to", () => {
    const approval = `No issues found.\nReviewed commit: ${HEAD}`;
    const then = (reviewer: ExternalReviewer, body: string) =>
      verdict(reviewer, {
        comments: [comment(HELPER, approval, 5), comment(HELPER, body, 6)],
        reviews: [review(HELPER, "commented", 5, { body: "No issues found.", commit: HEAD })],
      });
    for (const service of [SERVICE, without("commit_pattern")]) {
      const reviewer = reviewerOf(service);
      assert.equal(then(reviewer, "Thanks."), "approved", "the approval counts to begin with");
      for (const body of [
        "Found 1 issue.",
        `Found 1 issue. ${LINK}`,
        "Found 1 issue: https://forge.example/octo-org/widgets/pull/7#issuecomment-1234567890",
        `Found 1 issue.\nReviewed commit: ${HEAD}`,
        `Found 1 issue.\nReviewed commit: ${OLD}\nReviewed commit: ${HEAD}`,
      ]) {
        assert.equal(then(reviewer, body), "changes", body);
      }
    }
    const old = `Found 1 issue.\nReviewed commit: ${OLD}`;
    assert.equal(then(reviewerOf(SERVICE), old), "approved", "it says it read another commit");
    assert.equal(then(reviewerOf(without("commit_pattern")), old), "changes");
  });

  it("a quoted commit line never speaks for the reviewer", () => {
    const reviewer = reviewerOf(SERVICE);
    const says = (body: string) => verdict(reviewer, { comments: [comment(HELPER, body, 5)] });
    const named = (sha: string): string => `Reviewed commit: ${sha}`;
    assert.equal(says(`No issues found.\n${named(HEAD)}`), "approved");
    const quotes = (sha: string): string[] => [
      `> ${named(sha)}`,
      `  >${named(sha)}`,
      `The title is "${named(sha)}"`,
      `\`\`\`text\n${named(sha)}\n\`\`\``,
      `~~~~\n~~~\n${named(sha)}\n~~~~`,
      `\`\`\`\r\n${named(sha)}`,
      `Reviewed commit:\n> quoted\n${sha}`,
    ];
    for (const quote of quotes(HEAD)) {
      assert.notEqual(says(`No issues found.\n${quote}`), "approved", quote);
    }
    for (const quote of quotes(OLD)) {
      assert.equal(says(`Found 1 issue.\n${quote}`), "changes", quote);
    }
    const block = "```\nconst widget = 1;\n```";
    assert.equal(says(`No issues found.\n${named(HEAD)}\n${block}`), "approved");
    const after = `No issues found.\n${block}\n${named(HEAD)}`;
    assert.equal(says(after), "declined", "the end of a code block could itself be quoted");
  });

  it("a pattern never reaches the next line, which can be somebody else's words", () => {
    const ID = "([0-9a-f]{7,40})";
    // Past the configuration check, so that only the reading decides.
    const says = (match: string, commit: string, body: string, state?: "review"): string => {
      const reviewer = createCommentSummonedReviewer({
        kind: "comment-summoned",
        id: "second-opinion",
        actors: [{ id: "9001", bot: true }],
        summon: {},
        declined: [],
        approved: { in: ["comment", "review"], match, commit, commitFromReview: true },
        changes: { unresolvedThreads: false, changesRequestedReviews: true, match: "^Found" },
        policy: {
          ...{ maxSummonsPerHead: 1, silenceMinutes: 30, summonIdentity: "bot" },
          ...{ autoReviewsOnPush: true, allowTimeBoundApproval: true },
        },
      });
      return state === undefined
        ? verdict(reviewer, { comments: [comment(HELPER, body, 5)] })
        : verdict(reviewer, { reviews: [review(HELPER, "commented", 5, { body, commit: HEAD })] });
    };
    const quoting = (sha: string, end = "\n"): string =>
      ["No issues found.", "Reviewed the change.", `The author pointed at ${sha}`].join(end);
    for (const pattern of [`^Re\\D*${ID}`, `^\\s*Reviewed[^]*?${ID}`, `^Reviewed[\\s\\S]*?${ID}`]) {
      for (const end of ["\n", "\r\n"]) {
        assert.equal(says("^No issues", pattern, quoting(HEAD, end)), "declined", pattern);
      }
      for (const soft of ["\r", "\u2028", "\u2029"]) {
        // The title of the pull request, repeated inside one line of the reviewer's.
        const title = `No issues found.\nI read "Widgets${soft}Reviewed commit ${HEAD}".`;
        assert.equal(says("^No issues", pattern, title), "declined", JSON.stringify(soft));
        const approving = `I read "Widgets${soft}No issues found".\nReviewed commit ${HEAD}`;
        assert.equal(says("^No issues", `^Reviewed commit ${ID}`, approving), "declined");
        const finding = `No issues found.\nReviewed commit ${HEAD}${soft}Found 1 issue`;
        const either = says("^No issues", `^Reviewed commit ${ID}`, finding);
        assert.equal(either, "changes", "in doubt it is a finding");
      }
      const found = `Found 1 issue.\n${quoting(OLD)}`;
      assert.equal(says("^No issues", pattern, found), "changes", "findings stand");
      assert.equal(says("^No issues", pattern, quoting(OLD), "review"), "declined", "in doubt no");
    }
    const named = `Reviewed commit ${HEAD}`;
    for (const end of ["\n", "\r\n"]) {
      const own = ["No issues found.", "", named].join(end);
      assert.equal(says("^No issues", `^Reviewed[^]*?${ID}`, own), "approved", "a line of its own");
    }
    const across = `Result of the review:\nthe title says no issues\n${named}`;
    assert.equal(says("^Result[^]*?no issues", `^Reviewed commit ${ID}`, across), "declined");
  });

  it("quoted approving words approve nothing, although the reviewer names the commit itself", () => {
    // Not anchored, so that only the quote decides.
    const reviewer = reviewerOf({ ...SERVICE, approve_pattern: "No issues found" });
    const says = (body: string) =>
      verdict(reviewer, {
        comments: [comment(HELPER, `${body}\n\nReviewed commit: ${HEAD}`, 5)],
      });
    assert.equal(says("No issues found."), "approved");
    for (const quote of ["> No issues found.", "```ts\n// No issues found.\n```"]) {
      assert.equal(says(`I could not finish.\n${quote}`), "declined", quote);
      assert.equal(says(`Found 1 issue.\n${quote}`), "changes", quote);
    }
  });

  it("a refusal is no approval, and hides no findings", () => {
    const reviewer = reviewerOf(SERVICE);
    const says = (body: string) =>
      verdict(reviewer, {
        comments: [comment(HELPER, `${body}\nReviewed commit: ${HEAD}`, 5)],
      });
    assert.equal(says("Usage limit reached.\nNo issues found."), "declined");
    assert.equal(says("Usage limit reached.\nFound 1 issue."), "changes");
  });

  it("an answer that approves and raises findings is findings", () => {
    const reviewer = reviewerOf(SERVICE);
    const clean = `No issues found.\nReviewed commit: ${HEAD}`;
    const requested = review(HELPER, "changes_requested", 5, { body: clean, commit: HEAD });
    assert.equal(verdict(reviewer, { reviews: [requested] }), "changes", "in a review");
    const both = comment(HELPER, `${clean}\nFound 1 issue: fix the leak.`, 5);
    assert.equal(verdict(reviewer, { comments: [both] }), "changes", "in a comment");
    const later = comment(HELPER, clean, 6);
    assert.equal(verdict(reviewer, { comments: [both, later] }), "approved", "a later approval");
  });

  it("a review recorded on an earlier commit is asked about again, and blocks after an approval", () => {
    const reviewer = reviewerOf(SERVICE);
    const earlier = (minute: number) =>
      review(HELPER, "changes_requested", minute, { body: "Found 1 issue.", commit: OLD });
    assert.equal(verdict(reviewer, { reviews: [earlier(5)] }), "declined");
    const approved = review(HELPER, "commented", 5, { body: "No issues found.", commit: HEAD });
    assert.equal(verdict(reviewer, { reviews: [approved, earlier(6)] }), "changes");
  });

  it("without a commit_pattern a comment approves only where time may bind it", () => {
    const comments = [comment(HELPER, `No issues found in ${HEAD}.`, 5)];
    const plain = without("commit_pattern");
    assert.equal(verdict(reviewerOf(plain), { comments, headPushedAt: at(1) }), "declined");
    const byTime = reviewerOf({ ...plain, allow_time_bound_approval: true });
    assert.equal(verdict(byTime, { comments, headPushedAt: at(1) }), "approved");
    assert.equal(verdict(byTime, { comments, headPushedAt: at(6) }), "declined");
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
