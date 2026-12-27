import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JobKind, JsonObject, NewJob } from "../../../src/core/types.js";
import type { PullRequest, Target } from "../../../src/forge/types.js";
import {
  SUMMON_COMMENT_EFFECT,
  SUMMON_EFFECT,
  retryExternal,
} from "../../../src/pipeline/handlers/externalChain.js";
import type { RepoSettings } from "../../../src/pipeline/handlers/deps.js";
import type { ExternalReviewSetup } from "../../../src/pipeline/handlers/stageKit.js";
import { EXTERNAL_PENDING } from "../../../src/pipeline/handlers/externalReview.js";
import { fingerprintFinding } from "../../../src/pipeline/protocol/findingIdentity.js";
import { sameFinding } from "../../../src/pipeline/types.js";
import type { FindingFingerprint } from "../../../src/pipeline/types.js";
import { createAgentReviewer } from "../../../src/reviewers/agent.js";
import { createCommentSummonedReviewer } from "../../../src/reviewers/commentSummoned.js";
import { createNativeReviewReviewer } from "../../../src/reviewers/nativeReview.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";
import { createStatusCheckReviewer } from "../../../src/reviewers/statusCheck.js";
import type { ExternalReviewer, ReviewerPolicy } from "../../../src/reviewers/types.js";
import { FakeAgentReviewLauncher } from "../../fakes/agentReviewLauncher.js";
import { BOT, MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { storeState } from "./parity.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const HELPER = { login: "review-helper[bot]", id: "9001", isBot: true };
const CAROL = { login: "carol", id: "7007" };
const SUMMON_TEXT = "/review-helper review";
const MINUTE = 60_000;
const QUIET: ReviewerPolicy = {
  maxSummonsPerHead: 1,
  silenceMinutes: 0,
  summonIdentity: "bot",
  autoReviewsOnPush: false,
  allowTimeBoundApproval: false,
};

function helper(
  policy: Partial<ReviewerPolicy> = {},
  id = "helper",
  marker: "hidden" | "none" = "hidden",
  actor = HELPER,
): ExternalReviewer {
  return createCommentSummonedReviewer({
    kind: "comment-summoned",
    id,
    actors: [{ id: actor.id, login: actor.login, bot: true }],
    summon: { comment: SUMMON_TEXT, marker },
    approved: { in: ["comment"], match: "looks good", commit: "commit ([0-9a-f]{7,40})" },
    changes: { unresolvedThreads: true, changesRequestedReviews: true },
    declined: [],
    policy: {
      maxSummonsPerHead: 2,
      silenceMinutes: 20,
      summonIdentity: "bot",
      autoReviewsOnPush: false,
      allowTimeBoundApproval: false,
      ...policy,
    },
  });
}

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly target: Target;
  readonly key: string;
  run(): Promise<RunReport>;
  summons(): string[];
}

/** A queued job as the harness takes it: enqueued again, it is the same job. */
const again = ({ kind, dedupeKey, payload }: Job, threadKey: string): NewJob => ({
  ...{ kind, threadKey, dedupeKey, payload },
});
const kinds = (queued: readonly Job[]): JobKind[] => queued.map((job) => job.kind);

function scene(
  mode: "required" | "advisory" | "off" = "required",
  reviewers: readonly ExternalReviewer[] = [helper()],
): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: mode } });
  h.setup = {
    chain: { mode: "all", reviewers: reviewers.map((r) => r.id) },
    reviewers: createReviewerRegistry(reviewers),
    waitMs: 120 * MINUTE,
  };
  const pr = h.addOptedInPr();
  const target: Target = { kind: "pr", ...pr.ref };
  return {
    h,
    pr,
    target,
    key: h.threadKey(pr.ref),
    run: () => h.run(h.jobFor("run.external-review", pr.ref, { headSha: pr.headSha })),
    summons: () =>
      h.host
        .peekComments(target)
        .filter((c) => c.body.startsWith(SUMMON_TEXT))
        .map((c) => c.body),
  };
}

describe("run.external-review handler", () => {
  it("does nothing but hand over to the gate when the stage is off", async () => {
    const s = scene("off");
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.kind, "ignored");
    assert.equal(job.outcome.reason, "stage-off");
    assert.deepEqual(kinds(queued), ["run.merge"]);
    assert.deepEqual(s.h.host.writes(), []);
    assert.deepEqual(s.h.host.callsTo("comments.list"), []);
    assert.ok(s.h.events().includes("external.skipped"));
  });

  it("is put back when the repository is lost before the summons, and its owner summons once", async () => {
    const s = scene();
    const reserve = s.h.effects.reserve.bind(s.h.effects);
    s.h.effects.reserve = (threadKey, kind, key, head) => {
      if (kind === SUMMON_EFFECT && s.h.epoch === 1) s.h.epoch = 2;
      return reserve(threadKey, kind, key, head);
    };
    assert.equal((await s.run()).result, "requeued");
    assert.equal(s.summons().length, 0);
    s.h.clock.advance(5_000);
    assert.equal((await s.run()).job.outcome?.reason, "external-waiting");
    assert.equal(s.summons().length, 1);
  });

  it("never summons inside a review thread, also when one is open", async () => {
    const s = scene();
    s.h.host.addThread(s.pr.ref, { author: HELPER, body: "Rename this." });
    await s.run();
    assert.equal(s.h.host.callsTo("threads.reply").length, 0);
  });

  it("summons once through the effect ledger and parks with an expiry; a redelivery does not summon again", async () => {
    const s = scene();
    const first = await s.run();
    assert.equal(first.job.outcome?.reason, "external-waiting");
    assert.equal(s.summons().length, 1);
    assert.match(s.summons()[0] ?? "", new RegExp(`head=${s.pr.headSha} attempt=1`, "u"));
    const effect = await s.h.effects.get(s.key, SUMMON_EFFECT, `helper:${s.pr.headSha}:1`);
    assert.equal(effect?.state, "confirmed");
    assert.equal(effect.head, s.pr.headSha);

    const [wait] = await s.h.waits.list(s.key);
    assert.equal(wait?.reason, EXTERNAL_PENDING);
    assert.equal(wait.head, s.pr.headSha);
    assert.equal(wait.expiresAt?.getTime(), s.h.clock.now().getTime() + 20 * MINUTE);
    assert.equal(wait.followUp?.kind, "run.external-review");
    assert.deepEqual(first.queued, []);

    await s.run();
    assert.equal(s.summons().length, 1, "a repeated job must not post a second summon");
    assert.equal((await s.h.waits.list(s.key)).length, 1);
  });

  it("keeps the place in the merge line until the reviewer is late, and gives it up then", async () => {
    const s = scene();
    s.h.order = { order: "serial", maxWaitMs: 60 * MINUTE, ignores: () => false };
    const { headSha: head, baseBranch: base } = s.pr;
    const line = s.h.mergeLine;
    const other = s.h.threadKey({ ...s.pr.ref, number: 99 });
    await line.join(s.key, { base, head, paths: null });
    await line.join(other, { base, head, paths: null });
    await line.wait(other, {
      threadKey: s.key,
      number: s.pr.ref.number,
      shared: false,
      paths: null,
    });
    await s.run();
    assert.equal(line.rows.has(s.key), true);
    s.h.clock.advance(21 * MINUTE);
    const { queued } = await s.run();
    assert.equal(s.summons().length, 2, "it is asked again, and its answer still counts");
    assert.equal(line.rows.has(s.key), false);
    assert.ok(
      queued.some(({ threadKey }) => threadKey === other),
      "the next one is woken",
    );
  });

  it("binds an approval to the head, appends it to the verdict log once, and routes to the gate", async () => {
    const s = scene();
    await s.run();
    s.h.clock.advance(MINUTE);
    s.h.host.addComment(s.target, HELPER, `looks good at commit ${s.pr.headSha}`);
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.reason, "external-approved");
    assert.deepEqual(kinds(queued), ["run.merge"]);
    assert.equal(queued[0]?.payload["headSha"], s.pr.headSha);
    const [row] = await s.h.verdicts.history(s.key);
    assert.equal(row?.source, "helper");
    assert.equal(row.verdict, "pass");
    assert.equal(row.headSha, s.pr.headSha);

    await s.run();
    assert.equal((await s.h.verdicts.history(s.key)).length, 1, "redelivery appends nothing");
  });

  it("records the base branch with an answer, and the same answer once however the base moves", async () => {
    const s = scene();
    const { repo } = s.pr.ref;
    const branch = s.pr.baseBranch;
    await s.run();
    assert.deepEqual(s.h.host.callsTo("repo.branchHead"), [], "nothing to record, nothing read");
    const tip = await s.h.host.repo.branchHead(repo, branch);
    s.h.clock.advance(MINUTE);
    s.h.host.addComment(s.target, HELPER, `looks good at commit ${s.pr.headSha}`);
    await s.run();
    s.h.host.setBranch(repo, branch, "b".repeat(40));
    await s.run();
    const rows = await s.h.verdicts.history(s.key);
    assert.deepEqual(
      rows.map((row) => row.detail["base"]),
      [{ branch, diff: null, tip }],
    );
  });

  it("does not count an approval of an earlier commit for the new head", async () => {
    const s = scene();
    await s.run();
    s.h.clock.advance(MINUTE);
    s.h.host.addComment(s.target, HELPER, `looks good at commit ${s.pr.headSha}`);
    const head = s.h.host.pushHead(s.pr.ref);
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.reason, "external-waiting");
    assert.deepEqual(queued, []);
    assert.deepEqual(await s.h.verdicts.history(s.key), []);
    assert.match(s.summons().at(-1) ?? "", new RegExp(`head=${head} attempt=1`, "u"));
  });

  it("takes back Hail's own check when findings go to the fixer without the gate", async () => {
    for (const mode of ["required", "advisory"] as const) {
      const s = scene(mode);
      if (s.h.settings !== null) s.h.settings = { ...s.h.settings, reviewCheck: "hail/review" };
      await s.run();
      s.h.host.addThread(s.pr.ref, { author: HELPER, body: "Null check missing", line: 7 });
      await s.run();
      const states = s.h.host.callsTo("checks.publishOwn").map(({ args }) => args[1]);
      const failed = { name: "hail/review", sha: s.pr.headSha, state: "failure" };
      const wanted = mode === "required" ? [failed] : [];
      assert.deepEqual(
        states.map((state) => ({ ...(state as typeof failed), summary: undefined })),
        wanted.map((state) => ({ ...state, summary: undefined })),
      );
    }
  });

  it("routes findings to the fixer with external fingerprints that never equal an internal one", async () => {
    const s = scene();
    await s.run();
    s.h.host.addThread(s.pr.ref, { author: HELPER, body: "Null check missing", line: 7 });
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.reason, "external-changes");
    assert.deepEqual(kinds(queued), ["run.fixer"]);
    assert.equal(queued[0]?.payload["source"], "external");
    const [row] = await s.h.verdicts.history(s.key);
    assert.equal(row?.verdict, "changes");
    const findings = row.detail["findings"] as unknown as { fingerprint: FindingFingerprint }[];
    const external = findings[0]?.fingerprint;
    assert.ok(external);
    assert.equal(external.source, "external");
    const internal = fingerprintFinding(
      { title: "Null check missing", file: "src/widget.ts", line: 7 },
      "internal",
    );
    assert.equal(internal.titleHash, external.titleHash);
    assert.equal(sameFinding(internal, external), false);
  });

  it("stops with one notice instead of a fix round when the loop governor says stop", async () => {
    const s = scene();
    const asked: unknown[] = [];
    s.h.governor = ({ step, planning }) => {
      asked.push([step, planning]);
      return { action: "stop", reason: "max-fix-rounds", detail: "Three rounds ran." };
    };
    s.h.host.addThread(s.pr.ref, { author: HELPER });
    const { queued } = await s.run();
    assert.deepEqual(asked, [["fix", true]], "the fix is only planned here");
    assert.deepEqual(kinds(queued), ["run.notice"]);
    assert.equal(queued[0]?.payload["reason"], "max-fix-rounds");
    assert.equal(queued[0]?.payload["notice"], "limit-reached", "a limit is never a failed fix");
    await s.run();
    const after = await s.h.store.list({ states: ["queued"] });
    assert.deepEqual(kinds(after), ["run.notice"], "one notice job per (reason, head)");
  });

  it("tells people once when the loop governor parks it, and says nothing when the stage is advisory", async () => {
    for (const mode of ["required", "advisory"] as const) {
      const s = scene(mode);
      const until = new Date(s.h.clock.now().getTime() + 60 * MINUTE);
      s.h.governor = () => ({
        action: "park",
        reason: "external-limit",
        detail: "Two requests were made.",
        until,
      });
      const { queued } = await s.run();
      const waits = await s.h.waits.list(s.key);
      if (mode === "advisory") {
        assert.deepEqual(kinds(queued), ["run.merge"], "nothing stops: the gate goes on");
        assert.equal(waits.length, 0);
        continue;
      }
      assert.deepEqual(
        waits.map((wait) => wait.expiresAt),
        [until],
      );
      assert.deepEqual(kinds(queued), ["run.notice"]);
      assert.equal(queued[0]?.payload["notice"], "limit-parked");
      await s.run();
      const after = await s.h.store.list({ states: ["queued"] });
      assert.deepEqual(kinds(after), ["run.notice"], "one notice job per (reason, head)");
    }
  });

  it("records the same answer once when the log returns its keys in another order", async () => {
    const s = scene("advisory");
    s.h.host.addThread(s.pr.ref, { author: HELPER });
    const reorder = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reorder);
      if (typeof value !== "object" || value === null) return value;
      return Object.fromEntries(
        Object.entries(value)
          .reverse()
          .map(([key, inner]) => [key, reorder(inner)]),
      );
    };
    const atHead = s.h.verdicts.atHead.bind(s.h.verdicts);
    // A jsonb column does not keep key order.
    s.h.verdicts.atHead = async (...at) =>
      (await atHead(...at)).map((row) => ({ ...row, detail: reorder(row.detail) as JsonObject }));
    await s.run();
    await s.run();
    assert.equal((await s.h.verdicts.history(s.key)).length, 1);
  });

  it("records findings but does not block when the stage is advisory", async () => {
    const s = scene("advisory");
    s.h.host.addThread(s.pr.ref, { author: HELPER });
    const { queued } = await s.run();
    assert.deepEqual(kinds(queued), ["run.merge"]);
    assert.equal((await s.h.verdicts.history(s.key))[0]?.verdict, "changes");
  });

  describe("advisory findings that the repository has fixed", () => {
    const settingsOf = ({ h }: Scene): RepoSettings => {
      assert.ok(h.settings !== null);
      return h.settings;
    };
    const setupOf = ({ h }: Scene): ExternalReviewSetup => {
      assert.ok(h.setup !== null);
      return h.setup;
    };
    const fixing = (): Scene => {
      const s = scene("advisory");
      s.h.settings = { ...settingsOf(s), fixesAdvisory: true };
      return s;
    };
    const idle = (s: Scene) => s.h.store.supersedeQueued(s.key, "test");

    it("go to the fixer once for a commit", async () => {
      const s = fixing();
      s.h.host.addThread(s.pr.ref, { author: HELPER });
      const first = await s.run();
      assert.deepEqual(kinds(first.queued), ["run.fixer"]);
      assert.equal(first.queued[0]?.payload["source"], "external");
      // The fixer declined it, so the reviewer still asks for the change.
      await idle(s);
      assert.deepEqual(kinds((await s.run()).queued), ["run.merge"]);
      // A round of shadow mode stands for no live one, nor the other way round.
      await idle(s);
      s.h.mode = "shadow";
      assert.deepEqual(kinds((await s.run()).queued), ["run.fixer"]);
    });

    it("keep their round when a limit stops it, and go to the fixer once the limit is raised", async () => {
      const s = fixing();
      s.h.host.addThread(s.pr.ref, { author: HELPER });
      const { governor } = s.h;
      s.h.governor = ({ step }) =>
        step === "fix"
          ? { action: "stop", reason: "limit-fix-rounds", detail: "8 of 8" }
          : { action: "continue" };
      const limited = await s.run();
      assert.equal(limited.job.outcome?.reason, "external-limited");
      assert.deepEqual(kinds(limited.queued), ["run.merge"]);
      await idle(s);
      s.h.governor = governor;
      assert.deepEqual(kinds((await s.run()).queued), ["run.fixer"]);
    });

    for (const kind of ["review", "comment"] as const) {
      it(`start one round when they come in time, and nothing goes to the gate meanwhile (${kind})`, async () => {
        const s = fixing();
        await s.h.run(s.h.jobFor("pr.opened", s.pr.ref, {}, "opened"));
        await idle(s);
        await s.run();
        assert.equal((await s.h.waits.list(s.key)).length, 1);
        s.h.host.addThread(s.pr.ref, { author: HELPER });
        const comment = s.h.host.addComment(s.target, HELPER, "I left a remark.");
        await s.h.run(s.h.jobFor(kind, s.pr.ref, { commentId: comment.id }, "event"));
        s.h.clock.advance(2 * MINUTE);
        const ran: JobKind[] = [];
        for (;;) {
          const [next] = (await s.h.store.list({ threadKey: s.key, states: ["queued"] })).filter(
            (job) => job.kind !== "run.fixer",
          );
          if (next === undefined) break;
          ran.push(next.kind);
          await s.h.run(again(next, s.key));
        }
        assert.deepEqual(ran, ["run.external-review"]);
        assert.deepEqual(kinds(await s.h.store.list({ states: ["queued"] })), ["run.fixer"]);
        // A second look at the same findings, whatever brought it, leaves the fixer alone.
        assert.deepEqual(kinds((await s.run()).queued), ["run.fixer"]);
      });
    }

    describe("while the gate waits for an approval", () => {
      /** The gate is parked, the external reviewer opens a thread, and its event has arrived. */
      const woken = async (): Promise<Scene> => {
        const s = fixing();
        s.h.settings = { ...settingsOf(s), externalReviewerIds: [HELPER.id] };
        s.h.setup = { ...setupOf(s), waitMs: 20 * MINUTE };
        const asks = { approvals: 1, extraForBotAuthor: false, codeOwners: false };
        const terms = { ...asks, methods: null, queue: false, signed: false };
        s.h.world.hostRules = {
          ...{ state: "read", hidden: null, unsigned: null },
          sources: [{ rules: [], mayBypass: false, confirmable: true, terms }],
          lastPusher: { ok: true, value: CAROL },
        };
        await s.h.run(s.h.jobFor("pr.opened", s.pr.ref, {}, "opened"));
        await idle(s);
        await s.run();
        s.h.clock.advance(21 * MINUTE);
        await s.h.waits.takeExpired(s.h.clock.now(), 10);
        await s.run();
        await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha }));
        assert.deepEqual(await reasons(s), ["approvals-missing"]);
        await idle(s);
        s.h.host.addThread(s.pr.ref, { author: HELPER });
        await s.h.run(s.h.jobFor("review", s.pr.ref, {}, "r1"));
        return s;
      };
      const reasons = async (s: Scene): Promise<string[]> =>
        (await s.h.waits.list(s.key)).map(({ reason }) => reason);
      /** Runs what is queued, but the fixer, always the job of `first` before the others. */
      const drain = async (s: Scene, first: JobKind): Promise<JobKind[]> => {
        const ran: JobKind[] = [];
        for (;;) {
          assert.ok(ran.length < 10, ran.join(" > "));
          const due = (await s.h.store.list({ threadKey: s.key, states: ["queued"] })).filter(
            ({ kind }) => kind !== "run.fixer",
          );
          // The oldest of a kind first, as the store hands them out.
          const next = due.findLast(({ kind }) => kind === first) ?? due.at(-1);
          if (next === undefined) return ran;
          const early = next.availableAt.getTime() - s.h.clock.now().getTime();
          s.h.clock.advance(Math.max(0, early));
          ran.push(next.kind);
          await s.h.run(again(next, s.key));
        }
      };

      for (const first of ["run.merge", "run.external-review"] as const) {
        it(`the fixer comes before the notice, whichever job runs first (${first})`, async () => {
          const s = await woken();
          const ran = await drain(s, first);
          assert.ok(ran.includes("run.merge") && ran.includes("run.external-review"));
          assert.ok(!ran.includes("run.notice"), ran.join(" > "));
          const left = await s.h.store.list({ threadKey: s.key, states: ["queued"] });
          assert.deepEqual(kinds(left), ["run.fixer"]);
          // The fixer left the thread open and hands on to the gate: now a person is told, once.
          await idle(s);
          const { job, queued } = await s.h.run(s.h.jobFor("run.merge", s.pr.ref));
          assert.equal(job.outcome?.reason, "threads-unresolved");
          assert.deepEqual(kinds(queued), ["run.notice"]);
        });
      }

      it("a person is told when a limit keeps the fixer away, once", async () => {
        const s = await woken();
        s.h.governor = ({ step }) =>
          step === "fix"
            ? { action: "stop", reason: "limit-fix-rounds", detail: "8 of 8" }
            : { action: "continue" };
        const ran = await drain(s, "run.merge");
        assert.equal(ran.filter((kind) => kind === "run.notice").length, 1, ran.join(" > "));
      });
    });

    it("are looked for late without asking a reviewer that is still due", async () => {
      const second = { login: "second[bot]", id: "9002", isBot: true };
      const reviewers = [helper(), helper({}, "second", "hidden", second)];
      const s = scene("advisory", reviewers);
      s.h.settings = { ...settingsOf(s), fixesAdvisory: true };
      s.h.host.addThread(s.pr.ref, { author: HELPER });
      const look = s.h.jobFor("run.external-review", s.pr.ref, { late: true }, "late");
      const { queued } = await s.h.run(look);
      assert.deepEqual(kinds(queued), ["run.fixer"]);
      assert.deepEqual(s.summons(), []);
    });

    it("leave what the gate waits for alone when the round is taken or a limit stops it", async () => {
      const s = fixing();
      const until = new Date(s.h.clock.now().getTime() + 60 * MINUTE);
      const followUp = { kind: "run.merge" as const, payload: { headSha: s.pr.headSha } };
      const waitForChecks = () =>
        s.h.waits.wait(s.key, s.pr.headSha, "checks-pending", ["checks"], until, { followUp });
      await waitForChecks();
      s.h.host.addThread(s.pr.ref, { author: HELPER });
      const look = () =>
        s.h.run(s.h.jobFor("run.external-review", s.pr.ref, { late: true }, "late"));
      const { governor } = s.h;
      s.h.governor = () => ({ action: "stop", reason: "limit-fix-rounds", detail: "8 of 8" });
      const nothing = async (): Promise<void> => {
        const { job, queued } = await look();
        assert.equal(job.outcome?.reason, "external-no-late-findings");
        assert.deepEqual(kinds(queued), []);
        assert.equal((await s.h.waits.list(s.key)).length, 1);
      };
      await nothing();
      s.h.governor = governor;
      assert.deepEqual(kinds((await look()).queued), ["run.fixer"]);
      await idle(s);
      await waitForChecks();
      await nothing();
    });

    it("reach the fixer also when they come after the wait has ended and the gate has parked", async () => {
      const s = fixing();
      assert.ok(s.h.setup !== null);
      s.h.setup = { ...s.h.setup, waitMs: 20 * MINUTE };
      s.h.world.checks = "pending";
      const event = (kind: JobKind, id: string) => s.h.run(s.h.jobFor(kind, s.pr.ref, {}, id));
      await event("pr.opened", "opened");
      await idle(s);
      await s.run();
      s.h.clock.advance(21 * MINUTE);
      assert.equal((await s.h.waits.takeExpired(s.h.clock.now(), 10)).length, 1);
      assert.deepEqual(kinds((await s.run()).queued), ["run.merge"], "no answer in time");
      await idle(s);
      await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha }));
      const waits = async () => (await s.h.waits.list(s.key)).map(({ reason }) => reason);
      const parked = await waits();
      assert.equal(parked.length, 1);
      await idle(s);

      const late = async (): Promise<Job[]> =>
        (await s.h.store.list({ threadKey: s.key, states: ["queued"] })).filter(
          ({ kind }) => kind === "run.external-review",
        );
      const summons = s.summons().length;
      // Something else was said: the look finds nothing, asks nobody and leaves the wait alone.
      await event("review", "r1");
      const [nothing, ...more] = await late();
      assert.ok(nothing !== undefined);
      assert.deepEqual(more, []);
      const quiet = await s.h.run(again(nothing, s.key));
      assert.equal(quiet.job.outcome?.reason, "external-no-late-findings");
      assert.deepEqual([await waits(), s.summons().length], [parked, summons]);

      s.h.host.addThread(s.pr.ref, { author: HELPER });
      await event("review", "r2");
      const [found] = await late();
      assert.ok(found !== undefined);
      const gap = found.availableAt.getTime() - s.h.clock.now().getTime();
      assert.equal(gap, 2 * MINUTE, "one look every two minutes at most");
      s.h.clock.advance(gap);
      const { job, queued } = await s.h.run(again(found, s.key));
      assert.equal(job.outcome?.reason, "external-changes");
      assert.ok(kinds(queued).includes("run.fixer"));
      await event("review", "r3");
      assert.deepEqual(await late(), [], "the commit had its round");
    });
  });

  it("settles a summon whose outcome was never learned by reading back, not by posting again", async () => {
    const s = scene();
    const head = s.pr.headSha;
    s.h.host.addComment(
      s.target,
      BOT,
      `${SUMMON_TEXT}\n\n<!-- hail: summon reviewer=helper head=${head} attempt=1 -->`,
    );
    s.h.effects.seed(s.key, SUMMON_EFFECT, `helper:${head}:1`, "attempted", head);
    await s.run();
    assert.equal(s.summons().length, 1, "the summon already on the pull request is not repeated");
    const first = await s.h.effects.get(s.key, SUMMON_EFFECT, `helper:${head}:1`);
    assert.equal(first?.state, "confirmed");
    assert.equal(await s.h.effects.get(s.key, SUMMON_EFFECT, `helper:${head}:2`), null);
  });

  it("sends the summon when the read-back shows the earlier attempt never arrived", async () => {
    const s = scene();
    s.h.effects.seed(s.key, SUMMON_EFFECT, `helper:${s.pr.headSha}:1`, "attempted", s.pr.headSha);
    await s.run();
    assert.equal(s.summons().length, 1);
  });

  it("posts a lost marker-free summon again only after two spaced read-backs found nothing", async () => {
    const s = scene("required", [helper({}, "helper", "none")]);
    const key = `helper:${s.pr.headSha}:1`;
    s.h.effects.seed(s.key, SUMMON_EFFECT, key, "attempted", s.pr.headSha);
    s.h.effects.seed(s.key, SUMMON_COMMENT_EFFECT, key, "reserved", s.pr.headSha);
    assert.equal((await s.run()).result, "retry");
    assert.deepEqual(s.summons(), [], "one empty read-back is not proof of a lost post");
    s.h.clock.advance(5 * MINUTE);
    await s.run();
    assert.deepEqual(s.summons(), [SUMMON_TEXT]);
    const row = await s.h.effects.get(s.key, SUMMON_COMMENT_EFFECT, key);
    assert.equal(row?.state, "confirmed");
    await s.run();
    assert.equal(s.summons().length, 1);
  });

  it("settles an unknown review request by reading the reviewer's activity back", async () => {
    const people = createNativeReviewReviewer({
      kind: "native-review",
      id: "people",
      users: [{ id: CAROL.id, login: CAROL.login, bot: false }],
      requestReview: [CAROL.login],
      policy: {
        maxSummonsPerHead: 1,
        silenceMinutes: 0,
        summonIdentity: "bot",
        autoReviewsOnPush: false,
        allowTimeBoundApproval: false,
      },
    });
    const requests = (s: Scene): number =>
      s.h.host.writes().filter((w) => w.op === "reviews.requestReview").length;
    const arrived = scene("required", [people]);
    const head = arrived.pr.headSha;
    arrived.h.host.addReview(arrived.pr.ref, { author: CAROL, state: "changes_requested" });
    arrived.h.effects.seed(arrived.key, SUMMON_EFFECT, `people:${head}:1`, "attempted", head);
    await arrived.run();
    assert.equal(
      requests(arrived),
      0,
      "the reviewer already answered at this head: the request is not sent again",
    );
    const row = await arrived.h.effects.get(arrived.key, SUMMON_EFFECT, `people:${head}:1`);
    assert.equal(row?.state, "confirmed");

    const lost = scene("required", [people]);
    const other = lost.pr.headSha;
    lost.h.effects.seed(lost.key, SUMMON_EFFECT, `people:${other}:1`, "attempted", other);
    await lost.run();
    assert.equal(requests(lost), 1, "nothing was found, so the request is sent once");
  });

  it("settles an unknown review request that is standing on the pull request", async () => {
    const people = createNativeReviewReviewer({
      kind: "native-review",
      id: "people",
      users: [{ id: CAROL.id, login: CAROL.login, bot: false }],
      requestReview: [CAROL.login],
      policy: QUIET,
    });
    const s = scene("required", [people]);
    s.h.host.editPr(s.pr.ref, { requestedReviewers: [CAROL] });
    s.h.effects.seed(s.key, SUMMON_EFFECT, `people:${s.pr.headSha}:1`, "attempted", s.pr.headSha);
    await s.run();
    assert.deepEqual(s.h.host.writes(), []);

    // Sent live, and found by a job of shadow mode: it stays a real request, once live again too.
    const down = scene("required", [people]);
    const at = down.pr.headSha;
    down.h.host.editPr(down.pr.ref, { requestedReviewers: [CAROL] });
    down.h.effects.seed(down.key, SUMMON_EFFECT, `people:${at}:1`, "attempted", at);
    for (const mode of ["shadow", "live"] as const) {
      down.h.mode = mode;
      await down.run();
      const row = await down.h.effects.get(down.key, SUMMON_EFFECT, `people:${at}:1`);
      assert.deepEqual([row?.state, row?.detail?.["shadow"]], ["confirmed", undefined], mode);
    }
    assert.deepEqual(down.h.host.writes(), []);

    // A plain comment review removes the request and is no verdict: it still arrived.
    const seen = scene("required", [people]);
    const head = seen.pr.headSha;
    seen.h.host.addReview(seen.pr.ref, { author: CAROL, state: "commented" });
    seen.h.effects.seed(seen.key, SUMMON_EFFECT, `people:${head}:1`, "attempted", head);
    await seen.run();
    assert.deepEqual(seen.h.host.writes(), []);
  });

  it("settles an unknown agent review by its recorded result, and an earlier result does not settle a later one", async () => {
    const reviewOf = (s: Scene, launcher: FakeAgentReviewLauncher): ExternalReviewer => {
      const agent = createAgentReviewer(
        {
          kind: "agent",
          id: "second",
          independence: "allow",
          policy: { ...QUIET, maxSummonsPerHead: 2 },
        },
        launcher,
      );
      s.h.setup = {
        chain: { mode: "all", reviewers: [agent.id] },
        reviewers: createReviewerRegistry([agent]),
        waitMs: 120 * MINUTE,
      };
      return agent;
    };
    for (const [attempt, launches] of [
      [1, 0],
      [2, 1],
    ] as const) {
      const launcher = new FakeAgentReviewLauncher();
      const s = scene();
      reviewOf(s, launcher);
      const head = s.pr.headSha;
      const answered = s.h.clock.now().toISOString();
      s.h.reviewsByAgents = [
        {
          reviewerId: "second",
          head,
          at: answered,
          id: "run-1",
          runner: "runner-b",
          author: { kind: "not-hail" },
          result: { kind: "declined", reason: "busy", retryable: true },
        },
      ];
      if (attempt === 2) {
        await s.h.effects.confirm(s.key, SUMMON_EFFECT, `second:${head}:1`, { at: answered });
      }
      s.h.clock.advance(MINUTE);
      s.h.effects.seed(
        s.key,
        SUMMON_EFFECT,
        `second:${head}:${String(attempt)}`,
        "attempted",
        head,
      );
      await s.run();
      assert.equal(launcher.launched.length, launches, `attempt ${String(attempt)}`);
      const row = await s.h.effects.get(s.key, SUMMON_EFFECT, `second:${head}:${String(attempt)}`);
      assert.equal(row?.state, "confirmed");
    }
  });

  it("settles an unknown summon of a status reviewer from the check at the head", async () => {
    const s = scene("required", [
      createStatusCheckReviewer({
        kind: "status-check",
        id: "scan",
        check: "deep-scan",
        source: "app-77",
        policy: QUIET,
      }),
    ]);
    const head = s.pr.headSha;
    s.h.host.setCheck(s.pr.ref.repo, head, {
      name: "deep-scan",
      sourceId: "app-77",
      headSha: head,
      status: "completed",
      conclusion: "success",
    });
    s.h.effects.seed(s.key, SUMMON_EFFECT, `scan:${head}:1`, "attempted", head);
    const { job } = await s.run();
    assert.equal(job.outcome?.reason, "external-approved");
    assert.deepEqual(s.h.host.writes(), []);
    const row = await s.h.effects.get(s.key, SUMMON_EFFECT, `scan:${head}:1`);
    assert.equal(row?.state, "confirmed");
  });

  it("records a second set of findings from the same reviewer at the same head", async () => {
    const s = scene();
    s.h.host.addThread(s.pr.ref, { author: HELPER, body: "Null check missing", line: 7 });
    await s.run();
    await s.run();
    assert.equal((await s.h.verdicts.history(s.key)).length, 1, "the same answer is recorded once");
    s.h.host.addThread(s.pr.ref, { author: HELPER, body: "Off by one", line: 9 });
    await s.run();
    const rows = await s.h.verdicts.history(s.key);
    assert.deepEqual(
      rows.map((r) => [r.source, r.verdict, (r.detail["findings"] as unknown[]).length]),
      [
        ["helper", "changes", 1],
        ["helper", "changes", 2],
      ],
    );
  });

  it("asks a silent reviewer again within its budget, then stops with exactly one notice", async () => {
    const s = scene();
    await s.run();
    s.h.clock.advance(20 * MINUTE);
    const expired = await s.h.waits.takeExpired(s.h.clock.now(), 10);
    assert.equal(expired.length, 1);
    const followUp = await s.h.store.list({ states: ["queued"] });
    assert.deepEqual(kinds(followUp), ["run.external-review"], "expiry hands over atomically");

    await s.run();
    assert.equal(s.summons().length, 2);
    s.h.clock.advance(20 * MINUTE);
    const { job, queued } = await s.run();
    assert.equal(s.summons().length, 2, "the summon budget is per head");
    assert.equal(job.outcome?.reason, "external-stalled");
    const notices = queued.filter((q) => q.kind === "run.notice");
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.payload["notice"], "external-review-stalled");
    await s.run();
    const after = await s.h.store.list({ states: ["queued"], kinds: ["run.notice"] });
    assert.equal(after.length, 1);
  });

  const inTheMeantime: Record<string, (s: Scene) => void> = {
    "the pull request was closed": (s) => {
      s.h.host.editPr(s.pr.ref, { state: "closed" });
    },
    "the opt-in was withdrawn": (s) => {
      s.h.host.editPr(s.pr.ref, { labels: [] });
    },
    "a new commit was pushed": (s) => {
      s.h.host.pushHead(s.pr.ref);
    },
    "the answer arrived": (s) => {
      s.h.host.addComment(s.target, HELPER, `looks good, commit ${s.pr.headSha}`);
    },
  };
  for (const [what, happen] of Object.entries(inTheMeantime)) {
    it(`a wait that runs out says nothing about a missing answer when ${what}`, async () => {
      const s = scene();
      await s.run();
      s.h.clock.advance(121 * MINUTE);
      happen(s);
      assert.equal((await s.h.waits.takeExpired(s.h.clock.now(), 10)).length, 1);
      const [woken] = await s.h.store.list({ states: ["queued"], kinds: ["run.external-review"] });
      assert.ok(woken);
      const { queued } = await s.h.run(again(woken, s.key));
      assert.deepEqual(
        queued.filter((job) => job.kind === "run.notice"),
        [],
      );
    });
  }

  it("a park at a limit tells people when it begins, once, and is not parked again", async () => {
    const s = scene();
    s.h.governor = () => ({
      ...{ action: "park", reason: "limit-pr-max-rounds", detail: "The limit was reached." },
      until: new Date(s.h.clock.now().getTime() + 60 * MINUTE),
    });
    const { job, queued: told } = await s.run();
    assert.equal(job.outcome?.reason, "external-parked");
    assert.deepEqual(kinds(told), ["run.notice"]);
    assert.ok(told[0]);
    assert.equal(told[0].payload["notice"], "limit-parked");
    await s.h.run(again(told[0], s.key));
    assert.equal(s.h.host.peekComments(s.target).length, 1, "told when the park begins");
    s.h.clock.advance(61 * MINUTE);
    assert.equal((await s.h.waits.takeExpired(s.h.clock.now(), 10)).length, 1);
    const queued = await s.h.store.list({ states: ["queued"] });
    assert.deepEqual(kinds(queued), ["run.notice"]);
    assert.ok(queued[0]);
    await s.h.run(again(queued[0], s.key));
    assert.deepEqual(await s.h.waits.list(s.key), []);
    assert.deepEqual(s.summons(), []);
    assert.equal(s.h.host.peekComments(s.target).length, 1, "one notice");
  });

  it("a trusted retry after a stall starts the stage again at the same head", async () => {
    const s = scene();
    await s.run();
    for (let n = 0; n < 2; n += 1) {
      s.h.clock.advance(20 * MINUTE);
      await s.run();
    }
    assert.equal((await s.run()).job.outcome?.reason, "external-stalled");
    // What the command handler does for a trusted retry.
    await retryExternal(s.h.deps, s.key, s.pr.headSha);
    const asked = s.summons().length;
    const { job } = await s.run();
    assert.equal(job.outcome?.reason, "external-waiting", "the reviewer is waited for again");
    assert.equal(s.summons().length, asked + 1, "and asked again");
    assert.equal(new Set(s.summons()).size, asked + 1, "with a marker of its own");
  });

  it("asks the governor before anybody is asked, and only then", async () => {
    const s = scene();
    const steps: string[] = [];
    s.h.governor = (question) => {
      assert.equal(
        question.planning,
        undefined,
        "the model is asked here, so the size must be known",
      );
      steps.push(question.step);
      return steps.length > 1
        ? { action: "stop", reason: "external-limit", detail: "Too many requests." }
        : { action: "continue" };
    };
    await s.run();
    assert.deepEqual(steps, ["external"]);
    await s.run();
    assert.deepEqual(steps, ["external"], "a look that asks nobody is no round");
    s.h.clock.advance(20 * MINUTE);
    const { queued } = await s.run();
    assert.equal(s.summons().length, 1, "stopped before the second request");
    const notices = queued.filter((job) => job.kind === "run.notice");
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.payload["notice"], "limit-reached");
  });

  it("spends the commit's allowance once for a request that ended without a verdict", async () => {
    const s = scene();
    const spent = (): Promise<number> =>
      s.h.deps.agentStep.steps.read({
        threadKey: s.key,
        headSha: s.pr.headSha,
        step: "external-unanswered",
      });
    await s.run();
    assert.equal(await spent(), 0);
    s.h.clock.advance(20 * MINUTE);
    await s.run();
    await s.run();
    assert.equal(await spent(), 1, "one silent request, however often it is looked at");
    s.h.clock.advance(20 * MINUTE);
    await s.run();
    await s.run();
    assert.equal(await spent(), 2);
  });

  it("records an answer again after a different one, numbered by the reviewer's own rounds", async () => {
    const s = scene("advisory");
    const thread = s.h.host.addThread(s.pr.ref, { author: HELPER });
    await s.run();
    const [first] = await s.h.verdicts.history(s.key);
    assert.ok(first);
    await s.h.verdicts.record({ ...first, verdict: "pass", cycle: 2, detail: {} });
    await s.run();
    const rows = await s.h.verdicts.history(s.key);
    assert.deepEqual(
      rows.map((row) => [row.verdict, row.cycle]),
      [
        ["changes", 1],
        ["pass", 2],
        ["changes", 3],
      ],
      thread.id,
    );
  });

  it("stores the text of an agent reviewer's finding only, because no code host holds it", async () => {
    const forge = scene("advisory");
    forge.h.host.addThread(forge.pr.ref, { author: HELPER });
    await forge.run();
    const agent = scene("advisory", [
      createAgentReviewer(
        { kind: "agent", id: "second", independence: "allow", policy: QUIET },
        new FakeAgentReviewLauncher(),
      ),
    ]);
    agent.h.reviewsByAgents = [
      {
        reviewerId: "second",
        head: agent.pr.headSha,
        at: agent.h.clock.now().toISOString(),
        id: "run-1",
        runner: "runner-b",
        author: { kind: "not-hail" },
        result: {
          kind: "changes",
          findings: [{ source: "review", id: "f-1", body: "Off by one\n" + "x".repeat(20_000) }],
        },
      },
    ];
    await agent.run();
    const bodyOf = async (s: Scene): Promise<unknown> => {
      const found = (await s.h.verdicts.history(s.key))[0]?.detail["findings"];
      return (found as readonly JsonObject[])[0]?.["body"];
    };
    assert.equal(await bodyOf(forge), undefined);
    const body = await bodyOf(agent);
    assert.ok(typeof body === "string" && body.startsWith("Off by one"));
    assert.equal(body.length, 10_000);
  });

  it("spends one round per answered request, however many reviewers answer it", async () => {
    const other = { login: "second-helper[bot]", id: "9002", isBot: true };
    const s = scene("advisory", [helper(), helper({}, "second", "hidden", other)]);
    const rounds = (): Promise<number> =>
      s.h.deps.agentStep.steps.read({
        threadKey: s.key,
        headSha: s.pr.headSha,
        step: "external-run",
      });
    await s.run();
    assert.equal(await rounds(), 0, "a request without an answer is no round");
    s.h.host.addThread(s.pr.ref, { author: HELPER });
    s.h.host.addThread(s.pr.ref, { author: other });
    await s.run();
    await s.run();
    assert.equal((await s.h.verdicts.atHead(s.key, s.pr.headSha)).length, 2);
    assert.equal(await rounds(), 1);
    s.h.host.addThread(s.pr.ref, { author: HELPER });
    await s.run();
    assert.equal(await rounds(), 2, "a new answer of one reviewer is a new round");
  });

  it("refuses a reviewer named like one of Hail's own verdict sources", async () => {
    for (const id of ["internal", "decline"]) {
      const s = scene();
      if (s.h.setup === null) throw new Error("the scene has a chain");
      s.h.setup = { ...s.h.setup, chain: { mode: "all", reviewers: [id] } };
      const { queued } = await s.run();
      assert.equal(queued[0]?.payload["reason"], "external-not-configured");
      assert.deepEqual(s.h.host.writes(), []);
    }
  });

  it("stops with one notice when a reviewer that never falls silent passes the overall limit", async () => {
    const s = scene("required", [helper({ silenceMinutes: 0 })]);
    await s.run();
    const [wait] = await s.h.waits.list(s.key);
    assert.equal(wait?.expiresAt?.getTime(), s.h.clock.now().getTime() + 120 * MINUTE);
    s.h.clock.advance(60 * MINUTE);
    await s.run();
    const [again] = await s.h.waits.list(s.key);
    assert.equal(again?.expiresAt?.getTime(), wait.expiresAt.getTime(), "the limit does not slide");
    s.h.clock.advance(60 * MINUTE);
    const { queued } = await s.run();
    assert.equal(queued.filter((q) => q.kind === "run.notice").length, 1);
    assert.equal(queued[0]?.payload["reason"], "external-pending-expired");
  });

  it("asks nobody when somebody says off while the request waits, and answers the off", async () => {
    const s = scene();
    // The opt-in is on record, as the router writes it.
    await s.h.run(s.h.jobFor("pr.labeled", s.pr.ref));
    await s.h.store.supersedeQueued(s.key, "test");
    s.h.host.whileWaiting("comments.post", () => {
      s.h.clock.advance(1_000);
      s.h.host.addComment(s.target, MONA, "bot:off");
    });
    const { job } = await s.run();
    assert.equal(job.outcome?.reason, "no-consent");
    assert.deepEqual(s.summons(), []);
    const posted = s.h.host.peekComments(s.target).map(({ body }) => body);
    assert.equal(posted.filter((body) => body.startsWith("Hail is off")).length, 1);
  });

  it("asks nobody and says nothing without consent", async () => {
    const s = scene();
    s.h.host.editPr(s.pr.ref, { labels: [] });
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.kind, "ignored");
    assert.equal(job.outcome.reason, "no-consent");
    assert.deepEqual(s.h.host.writes(), []);
    assert.deepEqual(queued, []);
    assert.deepEqual(await s.h.waits.list(s.key), []);
  });

  it("stops with a notice when the stage is on and no chain is configured", async () => {
    const s = scene();
    s.h.setup = null;
    const { queued } = await s.run();
    assert.equal(queued[0]?.payload["reason"], "external-not-configured");
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("writes nothing once the lease is lost", async () => {
    const s = scene();
    s.h.effects.leaseLost = true;
    await s.run();
    assert.deepEqual(s.summons(), []);
  });

  it("in shadow mode sends nothing and records the summon flagged; live asks for real", async () => {
    const s = scene();
    s.h.mode = "shadow";
    const { job } = await s.run();
    assert.equal(job.outcome?.reason, "external-waiting");
    assert.deepEqual(s.h.host.writes(), []);
    assert.ok(s.h.events().includes("effect.would"));
    const key = `helper:${s.pr.headSha}:1`;
    const row = await s.h.effects.get(s.key, SUMMON_EFFECT, key);
    assert.equal(row?.state, "confirmed");
    assert.equal(row.detail?.["shadow"], true);
    const asked = row.detail["text"];
    assert.equal((await s.h.waits.list(s.key)).length, 1);

    // Time spent in shadow counts neither as silence nor against the overall limit.
    s.h.clock.advance(300 * MINUTE);
    s.h.mode = "live";
    const after = await s.run();
    assert.equal(after.job.outcome?.reason, "external-waiting");
    assert.equal(s.summons().length, 1, "the summon happens for real once the repository is live");
    const real = await s.h.effects.get(s.key, SUMMON_EFFECT, `${key}:live`);
    assert.equal(real?.state, "confirmed");
    assert.equal(real.detail?.["shadow"], undefined);
    assert.equal(real.detail?.["text"], undefined, "a comment that exists is not kept twice");
    assert.ok(typeof asked === "string" && asked !== "");
    assert.equal(s.summons()[0], asked, "the whole text was kept while it was held back");
    await s.run();
    assert.equal(s.summons().length, 1, "and only once");
  });

  // Shadow parity ends at the first request: one that was never sent cannot be late, so shadow
  // neither repeats it nor stalls on it. externalShadow.test.ts has the rules that hold instead.
  it("moves through the same states in shadow as live, up to the first request", async () => {
    const states: unknown[] = [];
    for (const mode of ["live", "shadow"] as const) {
      const s = scene("required", [helper({ silenceMinutes: 0 })]);
      s.h.mode = mode;
      const { job } = await s.run();
      assert.equal(job.outcome?.reason, "external-waiting", mode);
      states.push(await storeState(s.h));
      if (mode === "shadow") assert.deepEqual(s.h.host.writes(), []);
    }
    assert.deepEqual(states[1], states[0]);
  });

  it("asks nobody when writes are off, and stops with one notice job", async () => {
    const s = scene();
    s.h.mode = "off";
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.reason, "writes-off");
    assert.deepEqual(kinds(queued), ["run.notice"]);
    assert.deepEqual(s.h.host.writes(), []);
  });
});
