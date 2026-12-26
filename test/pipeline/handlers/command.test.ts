import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import type { JobKind } from "../../../src/core/types.js";
import type { Actor, Comment, PullRequest } from "../../../src/forge/types.js";
import { APPROVAL_EFFECT } from "../../../src/pipeline/handlers/command.js";
import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { EXTERNAL_RETRY_EFFECT } from "../../../src/pipeline/handlers/externalChain.js";
import { GATE_WAIT_EFFECT, SCAN_WAIT_EFFECT } from "../../../src/pipeline/handlers/gate.js";
import { MERGE_WAITED_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { COMMENT_WAIT_EFFECT } from "../../../src/pipeline/handlers/newComments.js";
import { SCAN_ENDED_EFFECT, SCAN_TRY_EFFECT } from "../../../src/pipeline/handlers/scan.js";
import { MERGE_EFFECT, QUEUE_FAILURE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { RESOLVE_ENDED_EFFECT } from "../../../src/pipeline/handlers/resolveConflict.js";
import { FOREIGN_ENTRY, FOREIGN_GONE_CLOCK } from "../../../src/pipeline/handlers/queueForeign.js";
import { BOB, BOT, MONA, createHarness } from "./harness.js";
import type { Harness, RunReport } from "./harness.js";
import { assertShadowParity } from "./parity.js";

interface Setup {
  readonly harness: Harness;
  readonly pr: PullRequest;
  readonly threadKey: string;
  /** Posts a comment as `author` a minute after the opt-in and runs its `comment` job. */
  say(author: Actor, body: string): Promise<RunReport>;
}

async function setup(options: Parameters<typeof createHarness>[0] = {}): Promise<Setup> {
  const harness = createHarness(options);
  const pr = harness.addOptedInPr();
  const threadKey = harness.threadKey(pr.ref);
  const target = { kind: "pr" as const, ...pr.ref };
  // The router has seen the opt-in; its queued first step is set aside.
  await harness.run(harness.jobFor("pr.labeled", pr.ref));
  await harness.store.supersedeQueued(threadKey, "test");
  const say = async (author: Actor, body: string): Promise<RunReport> => {
    harness.clock.advance(60_000);
    const comment = harness.host.addComment(target, author, body);
    // The payload's author and body are hints and deliberately wrong.
    const payload = { commentId: comment.id, body: "bot:fix", author: "mona", authorId: "u-mona" };
    return harness.run(harness.jobFor("comment", pr.ref, payload, comment.id));
  };
  return { harness, pr, threadKey, say };
}

const kinds = (report: RunReport): string[] => report.queued.map((job) => job.kind);
const botPosts = (s: Setup): string[] =>
  s.harness.host
    .peekComments({ kind: "pr", ...s.pr.ref })
    .filter((comment) => comment.author.id === BOT.id)
    .map((comment) => comment.body);

describe("command handler", () => {
  it("runs a maintainer's command read from the forge, and audits it before acting", async () => {
    const s = await setup();
    const report = await s.say(MONA, "bot:fix");
    assert.equal(report.result, "done");
    assert.deepEqual(
      report.queued.map((job) => [job.kind, job.payload["headSha"]]),
      [["run.fixer", s.pr.headSha]],
    );
    const audit = await s.harness.audit.list();
    assert.deepEqual(
      audit.map((row) => [row.actorId, row.action, row.outcome]),
      [["u-mona", "command.fix", "allowed"]],
    );
  });

  it("takes the text from the forge, not from the event: a payload that says fix does nothing", async () => {
    const s = await setup();
    const report = await s.say(MONA, "Looks good to me.");
    assert.equal(report.job.outcome?.reason, "not-a-command");
    assert.deepEqual(report.queued, []);
    assert.deepEqual(await s.harness.audit.list(), []);
  });

  it("refuses an outsider: no job, one audited denial, at most one terse answer per account", async () => {
    const s = await setup();
    const first = await s.say(BOB, "bot:fix");
    assert.equal(first.job.outcome?.reason, "denied");
    assert.deepEqual(first.queued, []);
    await s.say(BOB, "bot:review");
    const answers = botPosts(s);
    assert.equal(answers.length, 1);
    assert.match(answers[0] ?? "", /`bot:fix` was not run/u);
    const audit = await s.harness.audit.list();
    assert.deepEqual(audit.map((row) => [row.outcome, row.reason]).sort(), [
      ["denied", "role-too-low"],
      ["denied", "role-too-low"],
    ]);
  });

  it("stays silent in silent mode and never answers on a pull request that is not opted in", async () => {
    const silent = await setup({ settings: { denialNotice: "silent" } });
    await silent.say(BOB, "bot:fix");
    assert.deepEqual(botPosts(silent), []);
    const out = await setup();
    out.harness.host.editPr(out.pr.ref, { labels: [] });
    const report = await out.say(MONA, "bot:fix");
    assert.equal(report.job.outcome?.reason, "denied");
    assert.deepEqual(report.queued, []);
    assert.deepEqual(out.harness.host.writes(), []);
  });

  it("names the thread by the repository id in every call", async () => {
    const harness = createHarness();
    const { forgeId } = harness.host;
    harness.host.repoRef = (slug = "octo-org/widgets") => ({ forgeId, slug, id: "101" });
    const pr = harness.addOptedInPr();
    const seen: string[] = [];
    const ensure = harness.threads.ensure.bind(harness.threads);
    harness.threads.ensure = (key, repo, number, id) => {
      seen.push(`ensure ${id ?? "without an id"}`);
      return ensure(key, repo, number, id);
    };
    harness.clock.advance(60_000);
    const comment = harness.host.addComment({ kind: "pr", ...pr.ref }, MONA, "bot:fix");
    await harness.run(harness.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id));
    assert.ok(seen.length > 0);
    assert.deepEqual([...new Set(seen)], ["ensure 101"]);
  });

  it("runs one comment once when it arrives by webhook and again by polling", async () => {
    const s = await setup();
    const first = await s.say(MONA, "bot:fix");
    const original = first.job;
    await s.harness.store.supersedeQueued(s.threadKey, "test");
    const again = await s.harness.run({
      kind: "comment",
      threadKey: s.threadKey,
      dedupeKey: `${original.dedupeKey}:poll`,
      payload: original.payload,
    });
    assert.equal(again.job.outcome?.reason, "duplicate-command");
    assert.deepEqual(again.queued, []);
    assert.equal((await s.harness.audit.list()).length, 1);
  });

  it("does not treat an edited comment, a quoted tag or the bot's own text as a command", async () => {
    const s = await setup();
    const target = { kind: "pr" as const, ...s.pr.ref };
    s.harness.clock.advance(60_000);
    const comment = s.harness.host.addComment(target, MONA, "Thinking about it.");
    s.harness.host.editComment(target, comment.id, { body: "bot:fix", editor: BOB });
    const edited = await s.harness.run(
      s.harness.jobFor("comment", s.pr.ref, { commentId: comment.id }, comment.id),
    );
    assert.equal(edited.job.outcome?.reason, "denied");
    assert.equal((await s.say(MONA, "> bot:fix")).job.outcome?.reason, "not-a-command");
    const own = await s.say(BOT, "bot:fix");
    assert.equal(own.job.outcome?.reason, "denied");
    assert.deepEqual(own.queued, []);
  });

  it("refuses a command written before the opt-in", async () => {
    const harness = createHarness();
    const pr = harness.host.addPr({ author: { login: "alice", id: "u-alice" } });
    const target = { kind: "pr" as const, ...pr.ref };
    const early = harness.host.addComment(target, MONA, "bot:fix");
    harness.clock.advance(60_000);
    harness.host.editPr(pr.ref, { labels: ["bot"] }, MONA);
    const report = await harness.run(
      harness.jobFor("comment", pr.ref, { commentId: early.id }, early.id),
    );
    assert.equal(report.job.outcome?.reason, "denied");
    assert.equal((await harness.audit.list())[0]?.reason, "before-opt-in");
    assert.deepEqual(report.queued, []);
  });

  for (const [when, writtenAfter, handledBefore] of [
    ["before the opt-in", 60_000, false],
    ["in the second of the opt-in", 0, false],
    ["and handled before the opt-in", 60_000, true],
  ] as const) {
    it(`a hold written ${when} holds the merge and the fixer`, async () => {
      const harness = createHarness();
      const pr = harness.host.addPr({ author: { login: "alice", id: "u-alice" } });
      const target = { kind: "pr" as const, ...pr.ref };
      const early = harness.host.addComment(target, MONA, "bot:hold");
      const stranger = harness.host.addComment(target, { login: "eve", id: "u-eve" }, "bot:hold");
      const handle = (id: string) =>
        harness.run(harness.jobFor("comment", pr.ref, { commentId: id }, id));
      const optIn = (): void => {
        harness.clock.advance(writtenAfter);
        harness.host.editPr(pr.ref, { labels: ["bot"] }, MONA);
      };
      if (!handledBefore) optIn();
      const posts = harness.host.peekComments(target).length;
      const report = await handle(early.id);
      assert.equal(report.job.outcome?.kind, "done");
      assert.deepEqual(report.queued, []);
      assert.equal(harness.host.peekComments(target).length, posts, "nothing is posted");
      if (handledBefore) optIn();
      assert.equal((await handle(stranger.id)).job.outcome?.reason, "denied");
      const held = await harness.holds.active(harness.threadKey(pr.ref));
      assert.deepEqual(
        held.map(({ id }) => id),
        [`comment:${early.id}`],
      );
    });
  }

  it("enforces the rate limit after authorization", async () => {
    const hour = 3_600_000;
    const s = await setup({
      settings: {
        rateLimits: { perActor: { max: 1, windowMs: hour }, perPr: { max: 5, windowMs: hour } },
      },
    });
    assert.equal((await s.say(MONA, "bot:hold")).result, "done");
    const second = await s.say(MONA, "bot:fix");
    assert.equal(second.job.outcome?.reason, "denied");
    assert.deepEqual(second.queued, []);
    assert.equal((await s.harness.audit.list())[0]?.reason, "rate-limited");
  });

  it("writes a hold to the hold store and lifts it on unhold", async () => {
    const s = await setup();
    await s.say(MONA, "bot:hold");
    const held = await s.harness.holds.active(s.threadKey);
    assert.deepEqual(
      held.map((hold) => hold.placedBy),
      [{ id: "u-mona", login: "mona" }],
    );
    await s.say(MONA, "bot:unhold");
    assert.deepEqual(await s.harness.holds.active(s.threadKey), []);
  });

  it("holds for the tag of the description too, in every form, but not for a stranger or an example", async () => {
    for (const [author, body, holds] of [
      [MONA, "bot:hold-merge", true],
      [MONA, "- Bot:Hold", true],
      [MONA, '<!-- bot:hold-merge reason="freeze" -->', true],
      [BOB, "bot:hold-merge", false],
      [MONA, "> bot:hold-merge", false],
      [MONA, "```\nbot:hold-merge\n```", false],
      [MONA, "Use bot:hold-merge to hold.", false],
    ] as const) {
      const s = await setup();
      await s.say(author, body);
      const held = await s.harness.holds.active(s.threadKey);
      assert.equal(held.length, holds ? 1 : 0, body);
    }
    const s = await setup();
    assert.ok(s.harness.settings !== null);
    s.harness.settings = { ...s.harness.settings, holdMarkers: ["loop:wait", "bot:hold-merge"] };
    await s.say(MONA, "Loop:Wait");
    assert.equal((await s.harness.holds.active(s.threadKey)).length, 1);
  });

  it("renamed words: the default words still hold, and only the new word lifts", async () => {
    const s = await setup();
    assert.ok(s.harness.settings !== null);
    const { tags } = s.harness.settings;
    s.harness.settings = {
      ...s.harness.settings,
      holdMarkers: ["own:wait", "bot:hold-merge"],
      tags: { ...tags, unhold: "own:go" },
    };
    const holds = async () => (await s.harness.holds.active(s.threadKey)).length;
    for (const word of ["own:wait", "bot:hold", "bot:hold-merge"]) {
      await s.say(MONA, word);
      assert.equal(await holds(), 1, word);
      await s.say(MONA, "bot:unhold");
      assert.equal(await holds(), 1, "another bot's word lifts nothing");
      await s.say(MONA, "own:go");
      assert.equal(await holds(), 0, word);
    }
  });

  it("retry voids the notice at this head and re-drives the thread", async () => {
    const s = await setup();
    const head = s.pr.headSha;
    s.harness.effects.seed(
      s.threadKey,
      NOTICE_EFFECT,
      `limit-reached:max-rounds:${head}`,
      "confirmed",
      head,
    );
    s.harness.effects.seed(s.threadKey, TERMINAL_NOTICE_EFFECT, head, "confirmed", head);
    s.harness.effects.seed(
      s.threadKey,
      GATE_WAIT_EFFECT,
      `${head}:checks-pending`,
      "confirmed",
      head,
    );
    const scanKinds = [SCAN_ENDED_EFFECT, SCAN_TRY_EFFECT, SCAN_WAIT_EFFECT];
    s.harness.effects.seed(s.threadKey, COMMENT_WAIT_EFFECT, head, "confirmed", head);
    s.harness.effects.seed(s.threadKey, MERGE_WAITED_EFFECT, head, "confirmed", head);
    for (const kind of scanKinds) {
      s.harness.effects.seed(s.threadKey, kind, `${head}:1`, "confirmed", head);
    }
    const report = await s.say(MONA, "bot:retry");
    assert.deepEqual(kinds(report), ["run.internal-review"]);
    for (const kind of scanKinds) {
      const stands = await s.harness.effects.has(s.threadKey, kind, `${head}:1`);
      assert.equal(stands, false, `a scan that was given up starts afresh: ${kind}`);
    }
    assert.equal(
      await s.harness.effects.has(s.threadKey, GATE_WAIT_EFFECT, `${head}:checks-pending`),
      false,
      "a wait of the gate starts afresh",
    );
    const waits = await s.harness.effects.has(s.threadKey, COMMENT_WAIT_EFFECT, head);
    assert.equal(await s.harness.effects.get(s.threadKey, MERGE_WAITED_EFFECT, head), null);
    assert.equal(waits, false, "and so does the wait for comments");
    assert.equal(await s.harness.effects.has(s.threadKey, TERMINAL_NOTICE_EFFECT, head), false);
    assert.equal(
      await s.harness.effects.has(s.threadKey, NOTICE_EFFECT, `limit-reached:max-rounds:${head}`),
      false,
    );
    assert.ok(
      await s.harness.effects.has(s.threadKey, EXTERNAL_RETRY_EFFECT, `${head}:1`),
      "the external reviewers may be asked again",
    );
  });

  it("retry plans the step beside a queued job that is no step of the loop, and only then", async () => {
    const queue = async (s: Setup, kind: JobKind, suffix = "", payload = {}): Promise<void> => {
      const availableAt = new Date(s.harness.clock.now().getTime() + 3_600_000);
      const dedupeKey = `${s.threadKey}:${kind}${suffix}`;
      await s.harness.store.enqueue({
        ...{ kind, threadKey: s.threadKey, dedupeKey, payload, availableAt },
      });
    };
    for (const [kind, suffix] of [
      ["comment", ":later"],
      ["check_suite", ""],
      ["run.notice", ""],
      ["run.merge", ":scan-overdue"],
    ] as const) {
      const s = await setup();
      await queue(s, kind, suffix);
      const queued = kinds(await s.say(MONA, "bot:retry")).sort();
      assert.deepEqual(queued, [kind, "run.internal-review"].sort(), kind);
    }
    const busy = await setup();
    await queue(busy, "run.merge");
    assert.deepEqual(kinds(await busy.say(MONA, "bot:retry")), ["run.merge"]);
  });

  /** Makes the role of a team member who gives a command depend on a read of the code host. */
  const teamRole = (s: Setup): void => {
    const team = "octo-org/core";
    const { settings } = s.harness;
    assert.ok(settings !== null);
    const sources = { ...settings.authz.sources, teams: [{ team, role: "maintainer" as const }] };
    s.harness.settings = { ...settings, authz: { ...settings.authz, sources } };
    s.harness.permissions.setTeamMember(team, BOB.id ?? "", true);
  };

  it("tries a command again whose giver's role could not be read, and then runs it", async () => {
    const s = await setup();
    teamRole(s);
    s.harness.permissions.failTransiently();
    const first = await s.say(BOB, "bot:fix");
    assert.equal(first.job.state, "queued");
    assert.deepEqual(kinds(first), ["comment"], "nothing runs meanwhile");
    assert.deepEqual(await s.harness.audit.list(), []);
    assert.deepEqual(botPosts(s), []);
    s.harness.permissions.failWith = null;
    const { kind, threadKey, dedupeKey, payload, availableAt } = first.job;
    s.harness.clock.advance(availableAt.getTime() - s.harness.clock.now().getTime());
    const again = await s.harness.run({ kind, threadKey, dedupeKey, payload });
    assert.equal(again.result, "done");
    assert.deepEqual(kinds(again), ["run.fixer"]);
  });

  it("answers at the last try when the role stays unreadable", async () => {
    const s = await setup();
    teamRole(s);
    s.harness.permissions.failTransiently();
    let report = await s.say(BOB, "bot:fix");
    let tries = 1;
    while (report.job.state === "queued") {
      const { kind, threadKey, dedupeKey, payload, availableAt } = report.job;
      s.harness.clock.advance(availableAt.getTime() - s.harness.clock.now().getTime());
      report = await s.harness.run({ kind, threadKey, dedupeKey, payload });
      tries += 1;
    }
    assert.equal(tries, 6);
    assert.equal(report.job.outcome?.reason, "denied");
    assert.deepEqual(report.queued, []);
    assert.match(botPosts(s).join("\n"), /the account's role could not be read/u);
  });

  for (const what of ["consent", "the opt-in"])
    it(`tries a command again while ${what} cannot be read`, async () => {
      const s = await setup();
      const { readConsent } = s.harness.deps;
      const { optIns } = s.harness;
      const deps = s.harness.deps as { readConsent: typeof readConsent };
      if (what === "consent") {
        deps.readConsent = () =>
          Promise.resolve({
            mode: "label",
            granted: false,
            authorTrusted: true,
            reason: "unreadable",
          });
      } else {
        optIns.get = () => Promise.reject(new Error("invented store failure"));
      }
      const first = await s.say(MONA, "bot:fix");
      assert.equal(first.job.state, "queued");
      assert.deepEqual(kinds(first), ["comment"]);
      deps.readConsent = readConsent;
      Reflect.deleteProperty(optIns, "get");
      const { kind, threadKey, dedupeKey, payload, availableAt } = first.job;
      s.harness.clock.advance(availableAt.getTime() - s.harness.clock.now().getTime());
      const again = await s.harness.run({ kind, threadKey, dedupeKey, payload });
      assert.deepEqual(kinds(again), ["run.fixer"]);
    });

  it("retry goes on when the merge on record never left", async () => {
    const s = await setup();
    const head = s.pr.headSha;
    const { effects } = s.harness;
    await effects.reserve(s.threadKey, MERGE_EFFECT, head, head);
    await effects.markAttempted(s.threadKey, MERGE_EFFECT, head, undefined, true);
    assert.equal(kinds(await s.say(MONA, "bot:retry")).length, 1);
    assert.deepEqual(botPosts(s), []);
  });

  it("retry says that a merge with an unknown outcome is not tried again, and changes nothing", async () => {
    const s = await setup();
    const head = s.pr.headSha;
    const { effects } = s.harness;
    effects.seed(s.threadKey, MERGE_EFFECT, head, "attempted", head);
    effects.seed(s.threadKey, TERMINAL_NOTICE_EFFECT, head, "confirmed", head);
    assert.deepEqual(kinds(await s.say(MONA, "bot:retry")), []);
    assert.equal(botPosts(s).length, 1);
    assert.match(botPosts(s)[0] ?? "", /The merge is not tried again\..*push a new commit/su);
    assert.equal((await effects.get(s.threadKey, MERGE_EFFECT, head))?.state, "attempted");
    assert.ok(
      await effects.has(s.threadKey, TERMINAL_NOTICE_EFFECT, head),
      "the notice still stands, so the thread is not stranded",
    );
    await s.say(MONA, "bot:retry");
    assert.equal(botPosts(s).length, 2, "every retry is answered");
    s.harness.host.pushHead(s.pr.ref);
    assert.deepEqual(kinds(await s.say(MONA, "bot:retry")), ["run.internal-review"]);
  });

  it("retry clears a rejection by the merge queue, which proves that nothing was merged", async () => {
    const s = await setup();
    const head = s.pr.headSha;
    const { effects } = s.harness;
    const kindsHeld = [MERGE_EFFECT, QUEUE_FAILURE_EFFECT, FOREIGN_ENTRY, FOREIGN_GONE_CLOCK];
    for (const kind of kindsHeld) {
      await effects.reserve(s.threadKey, kind, head, head);
      await effects.confirm(s.threadKey, kind, head, { state: "evicted", reason: "x" });
    }
    assert.deepEqual(kinds(await s.say(MONA, "bot:retry")), ["run.internal-review"]);
    assert.deepEqual(botPosts(s), []);
    for (const kind of kindsHeld) {
      assert.equal(await effects.get(s.threadKey, kind, head), null);
    }
  });

  it("retry lets an agent try a conflict again that none settled", async () => {
    const s = await setup();
    const head = s.pr.headSha;
    const { effects } = s.harness;
    const key = `${head}:${"b".repeat(40)}`;
    await effects.reserve(s.threadKey, RESOLVE_ENDED_EFFECT, key, head);
    await effects.confirm(s.threadKey, RESOLVE_ENDED_EFFECT, key, { reason: "undecided" });
    await s.say(MONA, "bot:retry");
    assert.equal(await effects.get(s.threadKey, RESOLVE_ENDED_EFFECT, key), null);
  });

  it("extend records one audited limit grant for the head and re-drives", async () => {
    const s = await setup();
    const report = await s.say(MONA, "bot:extend");
    assert.deepEqual(kinds(report), ["run.internal-review"]);
    assert.deepEqual(
      s.harness.limitGrants.grants.map((grant) => [grant.head, grant.grantedBy.id]),
      [[s.pr.headSha, "u-mona"]],
    );
    const actions = (await s.harness.audit.list()).map((row) => row.action).sort();
    assert.deepEqual(actions, ["extend", "limit.extend"]);
    assert.equal((await s.say(BOB, "bot:extend")).job.outcome?.reason, "denied");
    assert.equal(s.harness.limitGrants.grants.length, 1);
  });

  it("approve records an approval bound to the current head and sends the thread to its next step", async () => {
    const s = await setup({ stages: { internal: "off", external: "off" } });
    const report = await s.say(MONA, `bot:approve ${s.pr.headSha.slice(0, 7)}`);
    assert.deepEqual(kinds(report), ["run.merge"]);
    const key = `${s.pr.headSha}:u-mona`;
    assert.equal(await s.harness.effects.has(s.threadKey, APPROVAL_EFFECT, key), true);
    assert.equal(
      (await s.harness.effects.get(s.threadKey, APPROVAL_EFFECT, key))?.head,
      s.pr.headSha,
    );
  });

  it("answers once, and enqueues nothing, when review is commanded but both stages are off", async () => {
    const s = await setup({ stages: { internal: "off", external: "off" } });
    const report = await s.say(MONA, "bot:review");
    assert.deepEqual(report.queued, []);
    await s.say(MONA, "bot:review");
    const answers = botPosts(s);
    assert.equal(answers.length, 1);
    assert.match(answers[0] ?? "", /turned off for this repository by configuration/u);
  });

  it("review picks the first review stage that is on", async () => {
    const s = await setup({ stages: { internal: "off", external: "required" } });
    assert.deepEqual(kinds(await s.say(MONA, "bot:review")), ["run.external-review"]);
  });

  it("a commanded fix with nothing open gets one answer, and its text is not repeated", async () => {
    const s = await setup({ stages: { internal: "off", external: "off" } });
    const fixer = async (): Promise<RunReport> => {
      const [job] = await s.harness.store.list({ kinds: ["run.fixer"], states: ["queued"] });
      assert.ok(job);
      const { kind, dedupeKey, payload } = job;
      return s.harness.run({ kind, threadKey: s.threadKey, dedupeKey, payload });
    };
    await s.say(MONA, "bot:fix rename the sprocket");
    const report = await fixer();
    assert.deepEqual(kinds(report), ["run.merge"], "the thread moves on as before");
    const [answer = "", ...more] = botPosts(s);
    assert.deepEqual(more, []);
    assert.match(answer, /Nothing is open at commit [0-9a-f]{12} that the fixer could work on\./u);
    assert.match(answer, /Text after `bot:fix` is not passed on to the fixer\./u);
    assert.doesNotMatch(answer, /sprocket/u);

    await s.say(MONA, "bot:fix");
    await fixer();
    assert.equal(botPosts(s).length, 2, "a second request gets its own answer");
    assert.equal(s.harness.agent.agents.calls.length, 0);
  });

  it("a commanded fix before the first review is answered, and the review comes next", async () => {
    const s = await setup();
    const [job] = (await s.say(MONA, "bot:fix")).queued;
    assert.ok(job);
    const { kind, dedupeKey, payload } = job;
    const again = { kind, threadKey: s.threadKey, dedupeKey, payload };
    assert.deepEqual(kinds(await s.harness.run(again)), ["run.internal-review"]);
    assert.equal(botPosts(s).length, 1);
    assert.match(botPosts(s)[0] ?? "", /has no review yet/u);
    await s.harness.run(again);
    assert.equal(botPosts(s).length, 1, "a repeated job answers nothing again");
  });

  it("a fix nobody asked for answers nobody", async () => {
    const s = await setup({ stages: { internal: "off", external: "off" } });
    await s.harness.run(s.harness.jobFor("run.fixer", s.pr.ref));
    assert.deepEqual(botPosts(s), []);
  });

  it("asks the loop governor before a commanded fix", async () => {
    const s = await setup();
    s.harness.governor = (state) =>
      state.step === "fix"
        ? { action: "stop", reason: "max-rounds", detail: "Round limit reached." }
        : { action: "continue" };
    const report = await s.say(MONA, "bot:fix");
    assert.deepEqual(
      report.queued.map((job) => [job.kind, job.payload["reason"]]),
      [["run.notice", "max-rounds"]],
    );
  });

  it("under command consent, on opts in and starts the loop; off stands the thread down", async () => {
    const harness = createHarness({
      settings: { consent: { mode: "command", on: "bot:on", off: "bot:off" } },
    });
    const pr = harness.host.addPr({ author: { login: "alice", id: "u-alice" } });
    const threadKey = harness.threadKey(pr.ref);
    const target = { kind: "pr" as const, ...pr.ref };
    const say = async (body: string): Promise<RunReport> => {
      harness.clock.advance(60_000);
      const comment = harness.host.addComment(target, MONA, body);
      return harness.run(harness.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id));
    };
    const on = await say("bot:on");
    assert.deepEqual(kinds(on), ["run.internal-review"]);
    assert.notEqual(await harness.optIns.get(threadKey), null);
    assert.equal(harness.optIns.openedBy.get(threadKey), MONA.id, "the opt-in names who gave it");
    const said = harness.log.events.find(({ name }) => name === "consent.opted-in");
    assert.equal(said?.fields["by"], MONA.id);
    const off = await say("bot:off\nbot:fix");
    assert.deepEqual(off.queued, [], "off wins and ends the comment; queued work is stood down");
    assert.equal(await harness.optIns.get(threadKey), null);
    assert.equal((await harness.deps.readConsent(pr.ref)).granted, false);
  });

  describe("consent by command that an edit gives back", () => {
    const opted = async () => {
      const harness = createHarness({
        settings: { consent: { mode: "command", on: "bot:on", off: "bot:off" } },
      });
      const pr = harness.host.addPr({ author: { login: "alice", id: "u-alice" } });
      const key = harness.threadKey(pr.ref);
      const target = { kind: "pr" as const, ...pr.ref };
      const handle = async (comment: Comment): Promise<RunReport> => {
        harness.clock.advance(60_000);
        return harness.run(
          harness.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id),
        );
      };
      const say = (body: string): Comment => {
        harness.clock.advance(60_000);
        return harness.host.addComment(target, MONA, body);
      };
      const edit = (comment: Comment, body: string): Promise<RunReport> => {
        harness.clock.advance(60_000);
        harness.host.editComment(target, comment.id, { body, editor: MONA });
        return handle(comment);
      };
      const on = say("bot:on");
      assert.deepEqual(kinds(await handle(on)), ["run.internal-review"]);
      const steps = async (): Promise<JobKind[]> =>
        (await harness.store.list({ threadKey: key, states: ["queued"] })).map(({ kind }) => kind);
      return { harness, pr, key, on, handle, say, edit, steps };
    };

    it("starts the loop again when the off is edited out of its comment", async () => {
      const s = await opted();
      const off = s.say("bot:off");
      await s.handle(off);
      assert.deepEqual([await s.steps(), await s.harness.optIns.get(s.key)], [[], null]);
      const report = await s.edit(off, "never mind");
      assert.equal(report.job.outcome?.reason, "not-a-command");
      assert.deepEqual(kinds(report), ["run.internal-review"]);
      assert.notEqual(await s.harness.optIns.get(s.key), null, "it is on record as opted in");
    });

    it("starts the loop again when a run ended at the off, and its event says only the edit", async () => {
      const s = await opted();
      const off = s.say("bot:off");
      // The watch ended the run and the job of the review. Nobody handled the off itself.
      await s.harness.store.supersedeQueued(s.key, "test");
      assert.deepEqual(kinds(await s.edit(off, "never mind")), ["run.internal-review"]);
    });

    it("starts the loop again when the on is edited out and back in, although it ran before", async () => {
      const s = await opted();
      await s.edit(s.on, "one moment");
      assert.deepEqual(await s.steps(), []);
      const report = await s.edit(s.on, "bot:on");
      assert.equal(report.job.outcome?.reason, "duplicate-command");
      assert.deepEqual(kinds(report), ["run.internal-review"]);
    });

    it("starts the loop again when the off is edited into a command that plans nothing", async () => {
      const s = await opted();
      const off = s.say("bot:off");
      await s.harness.store.supersedeQueued(s.key, "test");
      const report = await s.edit(off, "bot:hold");
      assert.equal((await s.harness.holds.active(s.key)).length, 1);
      assert.ok(kinds(report).includes("run.internal-review"));
    });

    for (const command of ["bot:retry", "bot:hold", "bot:on"]) {
      it(`starts the loop again when the off is edited into ${command} and an old stop notice stands`, async () => {
        const s = await opted();
        const off = s.say("bot:off");
        await s.handle(off);
        const head = s.pr.headSha;
        s.harness.effects.seed(s.key, TERMINAL_NOTICE_EFFECT, head, "confirmed", head);
        assert.ok(kinds(await s.edit(off, command)).includes("run.internal-review"));
        assert.notEqual(await s.harness.optIns.get(s.key), null, "it is on record as opted in");
      });
    }

    it("starts the loop again when the edited command only runs at the second try", async () => {
      const s = await opted();
      const off = s.say("bot:off");
      await s.handle(off);
      const head = s.pr.headSha;
      s.harness.effects.seed(s.key, TERMINAL_NOTICE_EFFECT, head, "confirmed", head);
      const { audit } = s.harness;
      const append = (): Promise<never> => Promise.reject(new TransientError("invented failure"));
      Object.assign(s.harness, { audit: { append } });
      s.harness.clock.advance(60_000);
      s.harness.host.editComment({ kind: "pr", ...s.pr.ref }, off.id, {
        body: "bot:hold",
        editor: MONA,
      });
      const job = s.harness.jobFor("comment", s.pr.ref, { commentId: off.id }, off.id);
      const first = await s.harness.run(job);
      Object.assign(s.harness, { audit });
      assert.equal(first.job.state, "queued", "it is tried again");
      s.harness.clock.advance(10 * 60_000);
      assert.ok(kinds(await s.harness.run(job)).includes("run.internal-review"));
    });

    it("plans nothing beside a step, a wait or the notice of a stop, and reads nothing more", async () => {
      const s = await opted();
      const { harness, key } = s;
      const head = s.pr.headSha;
      const plansNothing = async (what: string): Promise<void> => {
        const before = await s.steps();
        assert.deepEqual(kinds(await s.handle(s.say("thanks"))), before, what);
      };
      // The comment job reads the pull request once for consent, as it always did, and never again.
      const quiet = async (what: string): Promise<void> => {
        const before = harness.host.callsTo("prs.get").length;
        await plansNothing(what);
        assert.equal(harness.host.callsTo("prs.get").length, before + 1, what);
      };
      await harness.store.supersedeQueued(key, "test");
      await harness.store.enqueue(harness.jobFor("run.fixer", s.pr.ref, { headSha: head }));
      assert.equal((await harness.threads.get(key))?.headSha, head, "bot:on recorded it");
      await quiet("a queued step");
      assert.deepEqual(await s.steps(), ["run.fixer"]);
      await harness.store.supersedeQueued(key, "test");
      const until = new Date(harness.clock.now().getTime() + 3_600_000);
      await harness.waits.wait(key, head, "test", ["push"], until, { onExpiry: "notice" });
      await quiet("a wait");
      await harness.waits.clear(key);
      harness.effects.seed(key, TERMINAL_NOTICE_EFFECT, head, "confirmed", head);
      await quiet("the notice of a stop");
      await harness.effects.clearHead(key, TERMINAL_NOTICE_EFFECT, head);
      assert.deepEqual(kinds(await s.handle(s.say("thanks"))), ["run.internal-review"]);
    });

    it("starts nothing while the off stands", async () => {
      const s = await opted();
      await s.handle(s.say("bot:off"));
      assert.deepEqual(kinds(await s.handle(s.say("thanks"))), []);
    });
  });

  it("under label consent, on starts nothing and records nothing", async () => {
    const s = await setup();
    const report = await s.say(MONA, "bot:on");
    assert.equal(report.job.outcome?.reason, "not-a-command");
    assert.deepEqual(report.queued, []);
    const both = await s.say(MONA, "bot:on\nbot:fix");
    assert.deepEqual(kinds(both), ["run.fixer"], "another command beside it still runs");
  });

  it("does nothing more when consent is withdrawn while the command job runs", async () => {
    const s = await setup();
    const real = s.harness.deps.readConsent;
    let reads = 0;
    // The decision is read once to authorise; the label is gone by the read before acting.
    const readConsent: typeof real = (pr) => {
      reads += 1;
      if (reads === 2) s.harness.host.editPr(pr, { labels: [] });
      return real(pr);
    };
    Object.assign(s.harness.deps, { readConsent });
    const report = await s.say(MONA, "bot:fix\nbot:hold");
    assert.equal(report.job.outcome?.reason, "no-consent");
    assert.deepEqual(report.queued, []);
    // A hold only stops, so it is written down all the same.
    assert.equal((await s.harness.holds.active(s.threadKey)).length, 1);
  });

  it("in shadow mode makes the same state transitions as live and posts no refusal", async () => {
    const { shadow } = await assertShadowParity(async (harness) => {
      const pr = harness.addOptedInPr();
      const target = { kind: "pr" as const, ...pr.ref };
      await harness.run(harness.jobFor("pr.labeled", pr.ref));
      // Every comment is written before any job runs, so both runs see the same comment ids.
      const comments = (
        [
          [BOB, "bot:fix"],
          [BOB, "bot:review"],
          [MONA, "bot:hold"],
          [MONA, `bot:approve ${pr.headSha}`],
          [MONA, "bot:extend"],
        ] as const
      ).map(([author, body]) => {
        harness.clock.advance(60_000);
        return harness.host.addComment(target, author, body);
      });
      for (const comment of comments) {
        const payload = { commentId: comment.id };
        await harness.run(harness.jobFor("comment", pr.ref, payload, comment.id));
      }
    });
    assert.equal((await shadow.audit.list()).length, 6);
  });

  it("does nothing for a repository the ownership seam denies", async () => {
    const s = await setup();
    const denied = createHarness({
      overrides: { mayAct: () => Promise.resolve({ allowed: false as const }) },
    });
    const pr = denied.addOptedInPr();
    const comment = denied.host.addComment({ kind: "pr", ...pr.ref }, MONA, "bot:fix");
    denied.host.clearCalls();
    const report = await denied.run(
      denied.jobFor("comment", pr.ref, { commentId: comment.id }, comment.id),
    );
    assert.equal(report.job.outcome?.reason, "not-owned");
    assert.deepEqual(denied.host.calls, []);
    assert.ok(s);
  });
});
