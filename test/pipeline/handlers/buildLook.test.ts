import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { hashIssueText } from "../../../src/core/buildItems.js";
import type { BuildItem, BuildItemInsert } from "../../../src/core/buildItems.js";
import type { NewJob } from "../../../src/core/types.js";
import { known, unread } from "../../../src/forge/types.js";
import type { IssueCommentView, IssueView } from "../../../src/forge/types.js";
import { closesIssue } from "../../../src/pipeline/handlers/buildFacts.js";
import { buildLookJob } from "../../../src/pipeline/handlers/buildLook.js";
import type { PlanEnding, StoredPlanAnswer } from "../../../src/pipeline/handlers/planRun.js";
import type {
  BuildSettings,
  NoncedRunRequest,
  PlanningPorts,
} from "../../../src/pipeline/handlers/ports.js";
import { beginLine, endLine } from "../../../src/pipeline/protocol/extract.js";
import { findMarker } from "../../../src/util/markers.js";
import { MemoryBuildItemStore } from "../../fakes/memoryBuildItems.js";
import { MemoryIssueSource } from "../../fakes/memoryIssueSource.js";
import { fakeRunner } from "./agentFakes.js";
import type { AgentFakeOptions } from "./agentFakes.js";
import { createHarness, MAINTAINER_ID } from "./harness.js";

const BASE = "b".repeat(40);
const MINUTE = 60_000;
const slug = "octo-org/widgets";
const LABELLED = "2025-12-31T00:00:00.000Z";
const PLAN = {
  ...{ change: "Make the change.", files: ["src/example.ts"], estimatedLines: 5 },
  ...{ test: { file: "test/example.test.ts", name: "checks" }, premise: "still-true" },
};
const BUILD: BuildSettings = {
  ...{ enabled: true, label: "bot:build", maxOpenPrs: 3, attempts: 2, unreadWaitMs: 60 * MINUTE },
  tags: { approve: "bot:approve", answer: "bot:answer" },
  order: { priorityLabels: ["P0", "P1"], bugLabel: "bug" },
  protectedPaths: [".gitattributes"],
  concerns: { labels: [], paths: [], words: [] },
  rules: {
    ...{ maxChangedLines: 600, maxFiles: 40, maxShare: 0.5, maxParts: 5 },
    ...{ whenTooBig: "split", splitNotice: "comment" },
    approval: { mode: "never", labels: [] },
  },
};

function view(number: number, over: Partial<IssueView> = {}): IssueView {
  const touch = { editorId: known("u-mona"), at: known(LABELLED) };
  return {
    ...{ repoId: null, number, title: `Widget ${String(number)}`, body: known("It is broken.") },
    ...{ state: "open", labels: known(["bot:build"]), titleTouch: touch, bodyTouch: touch },
    bodyEdits: known({ edits: [], complete: true, lastEditedAt: null }),
    titleRenames: known([]),
    applied: known([{ label: "bot:build", accountId: known("u-mona"), at: known(LABELLED) }]),
    ...{ comments: [], commentsNext: known(null), blockedBy: known([]), readReason: null },
    ...over,
  };
}

async function setup(build: Partial<BuildSettings> = {}, agent: AgentFakeOptions = {}) {
  const source = new MemoryIssueSource();
  const w = createHarness({
    host: { issueSource: source },
    agent: { runners: [fakeRunner("alpha"), fakeRunner("beta")], ...agent },
  });
  const repo = w.host.addRepo(slug);
  w.host.setBranch(repo, "main", BASE);
  w.host.setFile(repo, BASE, "src/example.ts", "export const a = 1;\n");
  const repoId = await w.host.repo.stableId?.(repo);
  assert.ok(repoId);
  const items = new MemoryBuildItemStore({ now: () => w.clock.now() });
  const next: NewJob[] = [];
  const stored = new Map<string, StoredPlanAnswer & { readonly final?: PlanEnding }>();
  const checkouts = { made: 0, left: 0 };
  const role = w.agent.settings?.review;
  assert.ok(role);
  const planning: PlanningPorts = {
    settingsFor: () => ({ ...role, assignment: { ...role.assignment, role: "plan" } }),
    buildFor: () => ({ ...BUILD, ...build }),
    checkouts: {
      acquire: () => {
        checkouts.made += 1;
        return Promise.resolve({
          ...{ cwd: "/work/issue", scratchDir: "/work/scratch", workspaceId: "ws-1" },
          release: () => {
            checkouts.left += 1;
            return Promise.resolve();
          },
        });
      },
    },
    answers: () => ({
      stored: (id) => Promise.resolve(stored.get(id) ?? null),
      storeRaw: (id, answer) => {
        stored.set(id, answer);
        return Promise.resolve();
      },
      storeFinal: (id, final) => {
        const row = stored.get(id);
        assert.ok(row);
        stored.set(id, { ...row, final });
        return Promise.resolve();
      },
    }),
    items,
    leavePlanning: async (input) => {
      const moved = await items.compareAndSet(
        ...([input.key, "planning", input.revision, input.to, input.patch] as const),
      );
      if (moved && input.next !== null) next.push(input.next);
      return moved;
    },
  };
  Object.assign(w.deps.agentStep, { planning });
  const views = new Map<number, IssueView>();
  const show = (issue: IssueView): void => {
    views.set(issue.number, issue);
    source.put({ repo, number: issue.number }, { kind: "issue", issue });
  };
  /** Everything written on the issue, oldest first. */
  const written = (number = 12) => w.host.peekComments({ kind: "issue", repo, number });
  const key = (issue: number) => ({ forge: repo.forgeId, repoId, repo: slug, issue });
  return {
    ...{ w, repo, items, written, next, stored, checkouts, key },
    issue: (number: number, over: Partial<IssueView> = {}) => {
      if (!views.has(number)) w.host.addIssue({ slug, number });
      show(view(number, { comments: views.get(number)?.comments ?? [], ...over }));
    },
    /** Hail's notices on the issue: the reason and the number of the plan. */
    get said() {
      return written().flatMap(({ body }) => {
        const found = findMarker(body, "hail", "issue-notice")?.fields["key"];
        const [reason = "", , plan = ""] = found?.split(":") ?? [];
        return found === undefined ? [] : [{ reason, planNumber: Number(plan.slice(1)) }];
      });
    },
    /** A person writes on the issue, after everything that is there. */
    writes: (text: string, over: Partial<IssueCommentView> = {}, number = 12) => {
      w.clock.advance(MINUTE);
      const { id } = w.host.addComment({ kind: "issue", repo, number }, "mona", text);
      const at = known(w.clock.now().toISOString());
      const old = views.get(number) ?? assert.fail();
      const comment: IssueCommentView = {
        ...{ id, authorId: known(MAINTAINER_ID), createdAt: at, edited: known(false) },
        ...{ editorId: known(null), editedAt: unread(), minimized: known(false) },
        ...{ text: known({ value: text, truncated: false }), ...over },
      };
      show({ ...old, comments: [...old.comments, comment] });
      return id;
    },
    /** A person changes a comment of their own. */
    changes: (id: string, text: string, number = 12) => {
      const old = views.get(number) ?? assert.fail();
      const comments = old.comments.map((comment) =>
        comment.id === id
          ? { ...comment, text: known({ value: text, truncated: false }) }
          : comment,
      );
      show({ ...old, comments });
    },
    gone: (number: number) => {
      source.put({ repo, number }, { kind: "absent" });
    },
    row: async (number: number): Promise<BuildItem> => {
      const row = await items.get(key(number));
      assert.ok(row, `issue ${String(number)} has a row`);
      return row;
    },
    /** A row that was opted in with the text of {@link view}. */
    stands: async (number: number, over: Partial<BuildItemInsert> = {}) => {
      await items.insert({
        ...{ ...key(number), state: "waiting", optedAt: new Date(LABELLED), optedBy: "u-mona" },
        textHash: hashIssueText(`Widget ${String(number)}`, "It is broken."),
        ...{ textHashAt: w.clock.now(), ...over },
      });
    },
    /** The row holds the planning slot, as a worker that died left it. */
    planning: async (number: number) => {
      const { state, revision } = (await items.get(key(number))) ?? assert.fail();
      assert.equal(await items.compareAndSet(key(number), state, revision, "planning"), true);
    },
    /** The agent's next answers, in order. */
    answers: (...plans: (object | string)[]) => {
      w.agent.agents.script(
        ...plans.map((plan) => (_: unknown, { resultNonce: nonce }: NoncedRunRequest) => ({
          finalMessage:
            typeof plan === "string"
              ? plan
              : `${beginLine(nonce)}\n${JSON.stringify(plan)}\n${endLine(nonce)}`,
        })),
      );
    },
    look: async (number = 12) => {
      const { result, job, queued } = await w.run(buildLookJob(repo, repoId, number, repo.forgeId));
      return { result, reason: job.outcome?.reason, queued: queued.map(({ payload }) => payload) };
    },
    runs: () => w.agent.agents.calls.length,
  };
}

describe("a look at a labelled issue", () => {
  it("stores the issue, plans it and leaves the plan ready, with the slot free", async () => {
    const s = await setup();
    s.issue(12);
    s.answers(PLAN);
    assert.equal((await s.look()).reason, "build-planned");
    const row = await s.row(12);
    assert.deepEqual(
      [row.state, row.reason, row.planNumber, row.planBase, row.attempts, row.optedBy],
      ["ready", "build-planned", 1, BASE, 0, "u-mona"],
    );
    assert.equal(row.planDigest?.length, 64);
    assert.equal((row.plan as { change?: string }).change, "Make the change.");
    assert.deepEqual([s.checkouts, s.said], [{ made: 1, left: 1 }, []]);
    // Nothing waits for it, so another look changes nothing and pays for nothing.
    assert.equal((await s.look()).reason, "build-ready");
    assert.equal(s.runs(), 1);
  });

  it("does nothing for the label of a stranger, and nothing at all while building is off", async () => {
    const s = await setup();
    s.issue(12, {
      applied: known([{ label: "bot:build", accountId: known("u-bob"), at: known(LABELLED) }]),
    });
    assert.equal((await s.look()).reason, "build-not-opted-in");
    const off = await setup({ enabled: false });
    off.issue(12);
    assert.equal((await off.look()).reason, "build-disabled");
    for (const { items, key, runs } of [s, off]) {
      assert.deepEqual([await items.get(key(12)), runs()], [null, 0]);
    }
  });

  it("in shadow mode only says what it would do", async () => {
    const s = await setup();
    s.issue(12);
    s.w.mode = "shadow";
    assert.equal((await s.look()).reason, "build-opted-in");
    assert.deepEqual([await s.items.get(s.key(12)), s.runs(), s.said], [null, 0, []]);
    assert.ok(s.w.log.events.some(({ name }) => name === "build.shadow"));
  });

  it("refuses a name that belongs to another repository by now", async () => {
    const s = await setup();
    s.issue(12);
    const job = buildLookJob(s.repo, "another-id", 12, s.repo.forgeId);
    assert.equal((await s.w.run(job)).job.outcome?.reason, "issue-repository-moved");
    assert.equal(s.runs(), 0);
    const moved = { ...s.key(12), repoId: "another-id" };
    const opted = { optedAt: new Date(LABELLED), optedBy: "u-mona" };
    await s.items.insert({ ...moved, state: "waiting", ...opted, nextTryAt: s.w.clock.now() });
    await s.w.run(job);
    assert.ok(((await s.items.get(moved))?.nextTryAt ?? 0) > s.w.clock.now(), "it is put off");
  });

  it("asks a person once when the plan has a question, and says a new plan's question again", async () => {
    const s = await setup();
    s.issue(12);
    s.answers({ ...PLAN, question: "Which colour?" }, { ...PLAN, question: "Which size?" });
    assert.equal((await s.look()).reason, "build-question");
    await s.look();
    assert.deepEqual(
      s.said.map(({ reason, planNumber }) => [reason, planNumber]),
      [["build-question", 1]],
    );
    s.issue(12, {
      body: known("It is broken, in blue."),
      bodyEdits: known({
        edits: [{ editorId: known("u-mona"), at: known("2026-01-01T00:00:00.000Z") }],
        ...{ complete: true, lastEditedAt: "2026-01-01T00:00:00.000Z" },
      }),
    });
    await s.look();
    assert.deepEqual([s.said.length, s.said.at(-1)?.planNumber], [2, 2]);
  });
});

describe("a reply to Hail's question", () => {
  const approval = {
    rules: { ...BUILD.rules, approval: { mode: "always" as const, labels: [] } },
  };

  it("approves the shown plan, which is then built as it is", async () => {
    const s = await setup(approval);
    s.issue(12);
    s.answers(PLAN);
    assert.equal((await s.look()).reason, "build-plan-approval");
    const asked = await s.row(12);
    assert.deepEqual([asked.state, asked.questionCommentId], ["question", s.written()[0]?.id]);
    assert.match(s.written()[0]?.body ?? "", /Write `bot:approve` to approve/u);
    assert.equal((await s.look()).reason, "build-question", "nobody replied yet");
    const id = s.writes("Fine.\n\nbot:approve");
    assert.equal((await s.look()).reason, "build-planned");
    const row = await s.row(12);
    assert.deepEqual(
      [row.state, row.planNumber, row.planDigest, row.acceptedCommentId, row.questionCommentId],
      ["ready", 1, asked.planDigest, id, null],
    );
    assert.deepEqual([s.runs(), s.written().length], [1, 2]);
  });

  it("does not count for a stranger, a quote, an older comment or a changed comment", async () => {
    const s = await setup(approval);
    s.issue(12);
    s.writes("bot:approve");
    s.w.clock.advance(MINUTE);
    s.answers(PLAN);
    await s.look();
    s.writes("bot:approve", { authorId: known("7002") });
    s.writes("> bot:approve");
    s.writes("bot:approve", { edited: known(true), editorId: known("7002") });
    s.writes("bot:approve", { authorId: known(null) });
    assert.equal((await s.look()).reason, "build-question");
    assert.deepEqual([(await s.row(12)).state, s.runs(), s.said.length], ["question", 1, 1]);
  });

  it("waits when a comment cannot be read, and approves once it can", async () => {
    const s = await setup(approval);
    s.issue(12);
    s.answers(PLAN);
    await s.look();
    s.writes("bot:approve");
    s.writes("Something else.", { text: unread() });
    assert.equal((await s.look()).reason, "issue-facts-unread");
    const row = await s.row(12);
    assert.equal(row.state, "question");
    assert.ok(row.nextTryAt !== null);
    s.issue(12, { comments: [] });
    s.writes("bot:approve");
    assert.equal((await s.look()).reason, "build-planned");
  });

  it("an answer makes a new plan, whose approval needs its number", async () => {
    const s = await setup(approval);
    s.issue(12);
    s.answers({ ...PLAN, question: "Which colour?" }, PLAN);
    assert.equal((await s.look()).reason, "build-question");
    s.writes("bot:approve");
    await s.look();
    await s.look();
    assert.equal(s.written().length, 3, "one reply to an approval that answers nothing");
    assert.match(s.written()[2]?.body ?? "", /still has an open question/u);
    s.writes("bot:answer Blue.");
    assert.equal((await s.look()).reason, "build-plan-approval");
    let row = await s.row(12);
    assert.deepEqual([row.planNumber, row.attempts, row.acceptedCommentId], [2, 0, null]);
    assert.ok(s.w.agent.agents.calls[1]?.request.prompt.includes("Blue."));
    s.writes("bot:approve");
    await s.look();
    assert.match(s.written().at(-1)?.body ?? "", /write `bot:approve 2`/u);
    s.writes("bot:approve 2");
    assert.equal((await s.look()).reason, "build-planned");
    row = await s.row(12);
    assert.deepEqual([row.state, row.planNumber, s.runs()], ["ready", 2, 2]);
  });

  it("asks again when a new concern came up, and the next approval covers both", async () => {
    const s = await setup({
      ...approval,
      concerns: { labels: ["money", "art"], paths: [], words: [] },
    });
    s.issue(12, { labels: known(["bot:build", "money"]) });
    s.answers(PLAN);
    assert.equal((await s.look()).reason, "build-needs-approval");
    s.issue(12, { labels: known(["bot:build", "money", "art"]) });
    s.writes("bot:approve");
    assert.equal((await s.look()).reason, "build-needs-approval");
    const asked = await s.row(12);
    const notices = s.written().filter(({ body }) => body.includes("Concerns:"));
    assert.deepEqual(
      [asked.state, asked.acceptedCommentId, notices.length, asked.questionCommentId],
      ["question", null, 2, notices[1]?.id],
    );
    assert.match(notices[1]?.body ?? "", /money[^]*art/u);
    await s.look();
    assert.equal((await s.row(12)).state, "question", "the old approval is not taken again");
    s.writes("bot:approve");
    assert.equal((await s.look()).reason, "build-planned");
    assert.deepEqual([(await s.row(12)).state, s.runs()], ["ready", 1]);
  });

  it("comes back by itself when the question could not be posted", async () => {
    const s = await setup(approval);
    s.issue(12);
    s.answers(PLAN);
    s.w.host.fail("comments.post", "transient", { times: 99 });
    await s.look().catch(() => undefined);
    const lost = await s.row(12);
    assert.deepEqual([lost.state, lost.questionCommentId], ["question", null]);
    assert.ok(lost.nextTryAt !== null, "the regular look asks for it again");
    s.w.host.clearFailures();
    // Whether the lost comment arrived is proved by two readings with time between them.
    for (let look = 0; look < 3; look += 1) {
      s.w.clock.advance(60 * MINUTE);
      await s.look();
    }
    const row = await s.row(12);
    assert.equal(s.written().length, 1);
    assert.deepEqual([row.questionCommentId, row.nextTryAt], [s.written()[0]?.id, null]);
  });

  it("asks again when the answer was changed after the planner had it", async () => {
    const s = await setup();
    s.issue(12);
    s.answers({ ...PLAN, question: "Which colour?" }, PLAN, PLAN);
    await s.look();
    const id = s.writes("bot:answer Blue.");
    await s.look();
    assert.equal(s.runs(), 2);
    // The worker died before it stored the plan, and the words changed meanwhile.
    const { state, revision } = await s.row(12);
    const before = { planDigest: null, acceptedCommentId: id, acceptedTextDigest: "d".repeat(64) };
    assert.ok(await s.items.compareAndSet(s.key(12), state, revision, "waiting", before));
    s.changes(id, "bot:answer Green.");
    await s.look();
    assert.equal(s.runs(), 3);
    assert.ok(s.w.agent.agents.calls[2]?.request.prompt.includes("Green."));
  });

  it("leaves a minimized comment out", async () => {
    const s = await setup(approval);
    s.issue(12);
    s.answers(PLAN);
    await s.look();
    s.writes("bot:approve", { minimized: known(true) });
    assert.equal((await s.look()).reason, "build-question");
    assert.equal((await s.row(12)).state, "question");
  });

  it("never starts a split that is only proposed, whatever is approved", async () => {
    const s = await setup({ rules: { ...BUILD.rules, whenTooBig: "propose" } });
    s.issue(12);
    const part = { ...PLAN, change: "One half.", estimatedLines: 250 };
    s.answers({
      ...{ ...PLAN, estimatedLines: 500 },
      parts: [part, { ...part, change: "The other half." }],
    });
    assert.equal((await s.look()).reason, "build-split-proposed");
    assert.doesNotMatch(s.written()[0]?.body ?? "", /bot:approve/u);
    s.writes("bot:approve");
    await s.look();
    const row = await s.row(12);
    assert.deepEqual([row.state, row.parts.length, s.runs()], ["question", 0, 1]);
  });

  it("resumes a stored split by creating ordered child rows", async () => {
    const s = await setup();
    s.issue(12);
    const part = { change: "A bounded first step.", files: ["src/example.ts"], estimatedLines: 2 };
    await s.stands(12, {
      state: "split",
      plan: { ...PLAN, parts: [part, { ...part, change: "A bounded second step." }] },
      planDigest: "a".repeat(64),
      parts: [1, 2].map((number) => ({
        number,
        round: 1,
        issue: null,
        created: false,
        linked: false,
        done: false,
      })),
    });
    assert.equal((await s.look()).reason, "build-split");
    const parent = await s.row(12);
    assert.deepEqual(
      parent.parts.map(({ created }) => created),
      [true, true],
    );
    const first = await s.row(parent.parts[0]?.issue ?? 0);
    const second = await s.row(parent.parts[1]?.issue ?? 0);
    assert.deepEqual([first.parentIssue, first.part, first.waitsFor], [12, 1, null]);
    assert.deepEqual([second.parentIssue, second.part, second.waitsFor], [12, 2, first.issue]);
    assert.equal(s.said.length, 1);
  });

  it("asks once although the worker died before it noted that", async () => {
    const s = await setup(approval);
    s.issue(12);
    s.answers(PLAN);
    await s.look();
    const { state, revision } = await s.row(12);
    const lost = { notices: [], questionCommentId: null, questionAt: null };
    assert.ok(await s.items.compareAndSet(s.key(12), state, revision, state, lost));
    await s.look();
    const row = await s.row(12);
    assert.deepEqual([s.written().length, row.questionCommentId], [1, s.written()[0]?.id]);
  });

  it("goes on when the issue takes no comment", async () => {
    const s = await setup(approval);
    s.issue(12);
    s.answers(PLAN);
    s.w.host.fail("comments.post", "forbidden");
    assert.equal((await s.look()).reason, "build-plan-approval");
    assert.equal((await s.row(12)).questionCommentId, null);
    assert.ok(s.w.log.events.some(({ name }) => name === "build.notice-refused"));
  });
});

describe("the line of issues", () => {
  it("sends the look on to the issue that is first, and never plans two at once", async () => {
    const s = await setup();
    const top = known([
      { label: "bot:build", accountId: known("u-mona"), at: known(LABELLED) },
      { label: "P0", accountId: known("u-mona"), at: known(LABELLED) },
    ]);
    s.issue(12);
    s.issue(13, { labels: known(["bot:build", "P0"]), applied: top });
    await s.stands(13);
    const first = await s.look(12);
    assert.deepEqual([first.reason, first.queued[0]?.["issue"]], ["build-not-next", 13]);
    s.answers(PLAN);
    assert.equal((await s.look(13)).reason, "build-planned");
    assert.deepEqual(
      s.next.map(({ payload }) => payload["issue"]),
      [12],
      "whoever leaves the slot queues the next look",
    );
    await s.stands(14, { state: "building" });
    assert.equal((await s.look(12)).reason, "build-no-room");
    assert.equal(s.runs(), 1);
  });

  it("goes on with the next issue when the first one is withdrawn", async () => {
    const s = await setup();
    for (const number of [12, 13]) {
      s.issue(number);
      await s.stands(number);
    }
    s.issue(12, { labels: known([]) });
    const ended = await s.look(12);
    assert.deepEqual([ended.reason, ended.queued[0]?.["issue"]], ["build-label-gone", 13]);
    assert.equal((await s.row(12)).state, "stopped");
    assert.equal(s.said.length, 1);
  });

  it("does not build an issue that an open pull request closes", async () => {
    const s = await setup();
    s.issue(12);
    s.w.host.addPr({ number: 40, body: "Fixes #12." });
    assert.equal((await s.look()).reason, "build-has-pull-request");
    assert.deepEqual([(await s.row(12)).state, s.runs()], ["stopped", 0]);
  });
});

describe("a next try that has come", () => {
  it("is used up by the look, whether the issue is kept, waits or is not first", async () => {
    const s = await setup();
    const past = new Date(s.w.clock.now().getTime() - MINUTE);
    for (const number of [11, 12, 13]) s.issue(number);
    await s.stands(11, { state: "ready", nextTryAt: past });
    await s.look(11);
    assert.equal((await s.row(11)).nextTryAt, null, "kept");
    const labels = known(["bot:build", "P0"]);
    const applied = known(
      ["bot:build", "P0"].map((label) => ({
        ...{ label, accountId: known("u-mona"), at: known(LABELLED) },
      })),
    );
    s.issue(13, { labels, applied });
    await s.stands(12, { nextTryAt: past });
    await s.stands(13);
    assert.equal((await s.look(12)).reason, "build-not-next");
    assert.equal((await s.row(12)).nextTryAt, null, "not first");
    const full = await setup({ maxOpenPrs: 1 });
    for (const number of [11, 12]) full.issue(number);
    await full.stands(11, { state: "building" });
    await full.stands(12, { nextTryAt: past });
    assert.equal((await full.look(12)).reason, "build-no-room");
    assert.equal((await full.row(12)).nextTryAt, null, "waits for room");
  });
});

describe("a planner that does not come to a plan", () => {
  it("counts a crash as a real attempt and stops after the same one twice, with one notice", async () => {
    const s = await setup();
    s.issue(12);
    const crash = () => ({ ok: false, failure: { class: "failed" as const }, finalMessage: "" });
    s.w.agent.agents.script(crash, crash);
    assert.equal((await s.look()).reason, "build-retry-later");
    let row = await s.row(12);
    assert.deepEqual([row.state, row.attempts, row.failure?.run], ["waiting", 1, 1]);
    assert.equal(s.runs(), 1);
    s.w.clock.advance(11 * MINUTE);
    assert.equal((await s.look()).reason, "build-failure-repeated");
    row = await s.row(12);
    assert.deepEqual([row.state, s.runs(), s.said.length], ["stopped", 2, 1]);
  });

  it("asks again after an answer it could not use, instead of reading it back", async () => {
    const s = await setup();
    s.issue(12);
    s.answers("no result", "still none", PLAN);
    await s.look();
    s.w.clock.advance(11 * MINUTE);
    assert.equal((await s.look()).reason, "build-planned");
    assert.equal(s.runs(), 3);
  });

  it("never reads a bad answer back, also when a crash came in between", async () => {
    const s = await setup({ attempts: 4 });
    s.issue(12);
    s.answers("no result", "still none");
    await s.look();
    s.w.clock.advance(11 * MINUTE);
    s.w.agent.agents.script(() => ({ ok: false, failure: { class: "failed" }, finalMessage: "" }));
    await s.look();
    s.w.clock.advance(21 * MINUTE);
    s.answers(PLAN);
    assert.equal((await s.look()).reason, "build-planned");
    assert.equal(s.runs(), 4);
  });

  it("keeps a plan whose answer names characters that no database stores", async () => {
    const s = await setup();
    s.issue(12);
    s.answers({ ...PLAN, change: "Make\0 the \ud800change." });
    assert.equal((await s.look()).reason, "build-planned");
    assert.equal(
      ((await s.row(12)).plan as { change?: string }).change,
      "Make\uFFFD the \uFFFDchange.",
    );
  });

  it("an issue whose look fails for good leaves the line to the others, and stops the second time", async () => {
    const s = await setup();
    for (const number of [12, 13]) {
      s.issue(number);
      await s.stands(number);
    }
    s.w.host.fail("repo.fileAt", new Error("nothing can read this"));
    s.answers(PLAN);
    assert.equal((await s.look()).result, "failed");
    let row = await s.row(12);
    assert.deepEqual(
      [row.state, row.reason, row.attempts, row.failure?.run],
      ["waiting", "build-look-failed", 1, 1],
    );
    assert.deepEqual(
      s.next.map(({ payload }) => payload["issue"]),
      [13],
    );
    s.w.host.clearFailures();
    s.answers(PLAN);
    assert.equal((await s.look(13)).reason, "build-planned");
    s.w.host.fail("repo.fileAt", new Error("nothing can read this"));
    s.w.clock.advance(11 * MINUTE);
    assert.equal((await s.look()).result, "failed");
    assert.equal((await s.look()).reason, "build-failure-repeated");
    row = await s.row(12);
    assert.deepEqual([row.state, s.said.length, s.runs()], ["stopped", 1, 2]);
  });

  it("an issue that cannot even be read leaves the line without an attempt", async () => {
    const s = await setup();
    s.issue(12);
    await s.stands(12);
    s.w.host.fail("repo.branchHead", new Error("nothing can read this"));
    assert.equal((await s.look()).result, "failed");
    const row = await s.row(12);
    assert.deepEqual([row.state, row.attempts, row.failure], ["waiting", 0, null]);
    assert.ok(row.nextTryAt !== null && row.nextTryAt > s.w.clock.now());
  });

  it("comes back by itself when the first look at an issue fails for good", async () => {
    const s = await setup();
    s.issue(12);
    s.w.host.fail("prs.list", new Error("nothing can read this"));
    const { reason, queued } = await s.look();
    assert.deepEqual([reason, queued[0]?.["issue"]], ["build-look-failed", 12]);
    assert.equal(await s.items.get(s.key(12)), null);
  });

  it("says once that an error before planning lasts, and counts nothing", async () => {
    const s = await setup();
    s.issue(12);
    await s.stands(12);
    s.w.host.fail("repo.branchHead", new Error("nothing can read this"));
    for (let look = 0; look < 9; look += 1) {
      assert.equal((await s.look()).result, "failed");
      s.w.clock.advance(11 * MINUTE);
    }
    assert.deepEqual(
      [(await s.row(12)).attempts, s.said.map(({ reason }) => reason)],
      [0, ["issue-facts-unread"]],
    );
  });

  it("says it once although the queue tries again before the next try is due", async () => {
    const s = await setup();
    s.issue(12);
    await s.stands(12);
    s.w.host.fail("repo.branchHead", "transient", { times: 1000 });
    for (let look = 0; look < 100; look += 1) {
      await s.look();
      s.w.clock.advance(45_000);
    }
    assert.deepEqual(
      [(await s.row(12)).attempts, s.said.map(({ reason }) => reason)],
      [0, ["issue-facts-unread"]],
    );
  });

  it("writes nothing about an error in shadow mode", async () => {
    const s = await setup();
    s.issue(12);
    s.w.mode = "shadow";
    s.w.host.fail("prs.list", new Error("nothing can read this"));
    assert.deepEqual([(await s.look()).result, await s.items.get(s.key(12))], ["failed", null]);
    await s.stands(12);
    const { revision } = await s.row(12);
    assert.equal((await s.look()).result, "failed");
    assert.equal((await s.row(12)).revision, revision);
  });

  it("puts off every row whose next try has come, whatever its state, when the look fails", async () => {
    for (const state of ["stopped", "done", "ready", "split", "open"] as const) {
      const s = await setup();
      s.issue(12);
      await s.stands(12, { state, nextTryAt: s.w.clock.now() });
      s.w.host.fail("prs.list", new Error("nothing can read this"));
      await s.look();
      const row = await s.row(12);
      assert.equal(row.state, state);
      assert.ok(row.nextTryAt !== null && row.nextTryAt > s.w.clock.now(), state);
    }
  });

  it("counts a paid run that ends in an error that passes", async () => {
    const s = await setup();
    s.issue(12);
    s.answers(PLAN);
    s.w.host.fail("repo.fileAt", "transient");
    assert.equal((await s.look()).result, "retry");
    const row = await s.row(12);
    assert.deepEqual([row.state, row.attempts, row.failure], ["waiting", 1, null]);
  });

  it("a row that is kept waits for nothing", async () => {
    const s = await setup();
    s.issue(12);
    const past = new Date(s.w.clock.now().getTime() - MINUTE);
    await s.stands(12, { state: "stopped", nextTryAt: past, unreadWaitAt: past });
    await s.look();
    const row = await s.row(12);
    assert.deepEqual([row.state, row.nextTryAt, row.unreadWaitAt], ["stopped", null, null]);
  });

  it("knows after a crash whose turn was used", async () => {
    const s = await setup();
    s.issue(12);
    s.w.agent.agents.script(() => {
      throw new Error("the worker is gone");
    });
    await s.look();
    const used = (await s.row(12)).planTurn;
    assert.ok(used);
    s.answers(PLAN);
    s.w.clock.advance(11 * MINUTE);
    await s.look();
    assert.ok(((await s.row(12)).planTurn?.at ?? used.at) > used.at);
  });

  it("gives the line on when the issue in the slot was put on hold", async () => {
    const s = await setup();
    for (const number of [12, 13]) {
      s.issue(number);
      await s.stands(number, number === 12 ? { held: "needs-person" } : {});
    }
    await s.planning(12);
    assert.equal((await s.look()).reason, "build-held");
    assert.deepEqual(
      s.next.map(({ payload }) => payload["issue"]),
      [13],
    );
  });

  it("does not count an agent that was not available, and leaves the slot meanwhile", async () => {
    const s = await setup();
    s.issue(12);
    s.w.agent.agents.script(() => ({ ok: false, idleKilled: true, finalMessage: "" }));
    await s.look();
    const row = await s.row(12);
    assert.deepEqual([row.state, row.attempts, row.failure], ["waiting", 0, null]);
    assert.ok(row.nextTryAt !== null && row.nextTryAt > s.w.clock.now());
  });

  it("counts a run whose worker died, and uses its paid answer", async () => {
    const s = await setup();
    s.issue(12);
    s.answers(PLAN);
    await s.look();
    const paid = [...s.stored][0];
    assert.ok(paid);
    const again = await setup();
    again.issue(12);
    await again.stands(12);
    await again.planning(12);
    again.stored.set(...paid);
    assert.equal((await again.look()).reason, "build-planned");
    assert.deepEqual([again.runs(), (await again.row(12)).attempts], [0, 1]);
    // Every attempt died: it ends, however often the job comes back.
    const dead = await setup();
    dead.issue(12);
    await dead.stands(12, { attempts: 1 });
    await dead.planning(12);
    assert.equal((await dead.look()).reason, "build-attempts-used");
    assert.equal(dead.runs(), 0);
  });

  it("frees the slot without an attempt when the run is paused, and gives the job back", async () => {
    const s = await setup({}, { runners: [fakeRunner("alpha")] });
    s.issue(12);
    await s.w.agent.breakers.open({
      ...{ scope: "runner", scopeId: "alpha", reason: "quota", detail: {} },
      ...{ until: new Date(s.w.clock.now().getTime() + 5 * MINUTE), nextProbeAt: null },
    });
    assert.equal((await s.look()).result, "requeued");
    const row = await s.row(12);
    assert.deepEqual([row.state, row.attempts, s.runs()], ["waiting", 0, 0]);
  });
});

describe("what changes while the planner runs", () => {
  it("drops the plan when the label went, and stops with one notice", async () => {
    const s = await setup();
    s.issue(12);
    s.w.agent.agents.script((_, { resultNonce: nonce }) => {
      s.issue(12, { labels: known([]) });
      return { finalMessage: `${beginLine(nonce)}\n${JSON.stringify(PLAN)}\n${endLine(nonce)}` };
    });
    assert.equal((await s.look()).reason, "build-label-gone");
    const row = await s.row(12);
    assert.deepEqual([row.state, row.plan, s.said.length], ["stopped", null, 1]);
  });

  it("plans again when a maintainer changed the text, and never uses the plan of the old one", async () => {
    const s = await setup();
    s.issue(12);
    const answer = (nonce: string, change: string) => ({
      finalMessage: `${beginLine(nonce)}\n${JSON.stringify({ ...PLAN, change })}\n${endLine(nonce)}`,
    });
    s.w.agent.agents.script(
      (_, { resultNonce: nonce }) => {
        const at = s.w.clock.now().toISOString();
        s.issue(12, {
          body: known("Another text."),
          bodyEdits: known({
            edits: [{ editorId: known("u-mona"), at: known(at) }],
            ...{ complete: true, lastEditedAt: at },
          }),
        });
        return answer(nonce, "The old one.");
      },
      (_, { resultNonce: nonce }) => answer(nonce, "The new one."),
    );
    assert.equal((await s.look()).reason, "build-planned");
    const row = await s.row(12);
    assert.equal((row.plan as { change?: string }).change, "The new one.");
    assert.equal(row.textHash, hashIssueText("Widget 12", "Another text."));
  });
});

describe("what cannot be read", () => {
  it("waits without an attempt, says so once after the limit, and goes on by itself", async () => {
    const s = await setup();
    s.issue(12, { labels: unread() });
    await s.stands(12);
    for (let look = 0; look < 15; look += 1) {
      assert.equal((await s.look()).reason, "issue-facts-unread");
      s.w.clock.advance(6 * MINUTE);
    }
    const row = await s.row(12);
    assert.deepEqual([row.state, row.attempts, s.said.length], ["waiting", 0, 1]);
    s.issue(12);
    s.answers(PLAN);
    assert.equal((await s.look()).reason, "build-planned");
    assert.equal((await s.row(12)).unreadWaitAt, null);
  });

  it("an issue that is gone ends only when its repository can be read", async () => {
    const s = await setup();
    s.gone(12);
    await s.stands(12);
    assert.equal((await s.look()).reason, "issue-absent");
    assert.equal((await s.row(12)).state, "stopped");
  });
});

it("a pull request names the issue it closes only by a closing word and this repository", () => {
  const repo = { forgeId: "github", slug };
  for (const body of [
    "Fixes #12",
    "closes: octo-org/widgets#12.",
    "x\nResolved https://github.example/Octo-Org/Widgets/issues/12",
  ])
    assert.equal(closesIssue(body, repo, 12), true, body);
  for (const body of [
    "See #12",
    "Fixes #123",
    "Fixes other/widgets#12",
    "Fixes https://github.example/other/widgets/issues/12",
    "prefixes #12",
  ])
    assert.equal(closesIssue(body, repo, 12), false, body);
});
