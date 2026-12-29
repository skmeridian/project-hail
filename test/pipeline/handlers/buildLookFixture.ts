/** An issue, its rows and one fake code host, for the tests of the build look. */
import assert from "node:assert/strict";

import { countOpenByHail, hashIssueText } from "../../../src/core/buildItems.js";
import type { BuildItem, BuildItemInsert } from "../../../src/core/buildItems.js";
import type { NewJob } from "../../../src/core/types.js";
import { known, unread } from "../../../src/forge/types.js";
import type { IssueCommentView, IssueSource, IssueView } from "../../../src/forge/types.js";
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
import { BOT_ID, createHarness, MAINTAINER_ID } from "./harness.js";
import type { FakeCodeHostOptions } from "../../fakes/fakeCodeHost.js";

export const BASE = "b".repeat(40);
export const MINUTE = 60_000;
export const slug = "octo-org/widgets";
export const LABELLED = "2025-12-31T00:00:00.000Z";
export const PLAN = {
  ...{ change: "Make the change.", files: ["src/example.ts"], estimatedLines: 5 },
  ...{ test: { file: "test/example.test.ts", name: "checks" }, premise: "still-true" },
};
export const BUILD: BuildSettings = {
  ...{ enabled: true, label: "bot:build", maxOpenPrs: 3, attempts: 2, unreadWaitMs: 60 * MINUTE },
  placeNoticeMs: 120 * MINUTE,
  tags: { approve: "bot:approve", answer: "bot:answer" },
  order: { priorityLabels: ["P0", "P1"], bugLabel: "bug" },
  protectedPaths: [".gitattributes"],
  concerns: { labels: [], paths: [], words: [] },
  neverDocumentation: [],
  rules: {
    ...{ maxChangedLines: 600, maxFiles: 40, maxShare: 0.5, maxParts: 5 },
    ...{ whenTooBig: "split", splitNotice: "comment" },
    approval: { mode: "never", labels: [] },
  },
};

export function view(number: number, over: Partial<IssueView> = {}): IssueView {
  const touch = { editorId: known("u-mona"), at: known(LABELLED) };
  return {
    ...{
      repoId: null,
      authorId: known("u-mona"),
      number,
      title: `Widget ${String(number)}`,
      body: known("It is broken."),
    },
    ...{ state: "open", labels: known(["bot:build"]), titleTouch: touch, bodyTouch: touch },
    bodyEdits: known({ edits: [], complete: true, lastEditedAt: null }),
    titleRenames: known([]),
    applied: known([{ label: "bot:build", accountId: known("u-mona"), at: known(LABELLED) }]),
    ...{ comments: [], commentsNext: known(null), blockedBy: known([]), readReason: null },
    ...over,
  };
}

export async function setup(
  build: Partial<BuildSettings> = {},
  agent: AgentFakeOptions = {},
  host: FakeCodeHostOptions = {},
) {
  const source = new MemoryIssueSource();
  const views = new Map<number, IssueView>();
  /** An issue that Hail created is read as it was created. */
  const reads: IssueSource = {
    listOpen: (repo, query) => source.listOpen(repo, query),
    read: (ref) => {
      const made = w.host.peekIssues(ref.repo).find(({ ref: { number } }) => number === ref.number);
      if (views.has(ref.number) || made?.author.id !== BOT_ID) return source.read(ref);
      const created = view(ref.number, {
        ...{ title: made.title, body: known(made.body), state: made.state },
        ...{ labels: known([]), applied: known([]), authorId: known(BOT_ID) },
      });
      return Promise.resolve({ kind: "issue", issue: created });
    },
  };
  const w = createHarness({
    host: { issueSource: reads, ...host },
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
    leaveSlot: async (input) => {
      if (input.room !== undefined) {
        const others = (await items.list(input.key)).filter(
          ({ issue }) => issue !== input.key.issue,
        );
        const count = countOpenByHail(input.room.listed, others);
        if (!count.known || count.value >= input.room.most) return false;
      }
      const moved = await items.compareAndSet(
        ...([input.key, input.from, input.revision, input.to, input.patch] as const),
      );
      if (moved && input.next !== null) next.push(input.next);
      return moved;
    },
  };
  Object.assign(w.deps.agentStep, { planning });
  w.builds = items;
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
      // What earlier looks asked for is not this look's.
      await w.store.reap(60);
      for (const { threadKey } of await w.store.list({ states: ["queued"] }))
        await w.store.supersedeQueued(threadKey, "test");
      const { result, job, queued } = await w.run(buildLookJob(repo, repoId, number, repo.forgeId));
      return { result, reason: job.outcome?.reason, queued: queued.map(({ payload }) => payload) };
    },
    runs: () => w.agent.agents.calls.length,
  };
}
