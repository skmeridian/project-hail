import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { issueFacts } from "../../../src/pipeline/build/issueFacts.js";
import { mayBuild } from "../../../src/pipeline/build/mayBuild.js";
import { renderPlannerPrompt } from "../../../src/pipeline/handlers/planPrompt.js";
import type { IssueCommentView, IssueView, Known } from "../../../src/forge/types/issueSource.js";
import type { AccountRole } from "../../../src/pipeline/build/facts.js";

const k = <T>(value: T): Known<T> => ({ known: true, value });
const u = <T = never>(): Known<T> => ({ known: false });
const maintainer: AccountRole = { accountId: "17", role: "maintainer" };
const stranger: AccountRole = { accountId: "23", role: "contributor" };
function view(over: Partial<IssueView> = {}): IssueView {
  return {
    repoId: "42",
    authorId: k("17"),
    number: 7,
    title: "Fix the widget",
    body: k("It is broken."),
    state: "open",
    labels: k(["bot:build"]),
    titleTouch: { editorId: k("17"), at: k("2026-01-01T00:00:00Z") },
    bodyTouch: { editorId: k("17"), at: k("2026-01-01T00:00:00Z") },
    bodyEdits: k({ edits: [], complete: true, lastEditedAt: null }),
    titleRenames: k([]),
    applied: k([{ label: "bot:build", accountId: k("17"), at: k("2026-01-01T00:00:00Z") }]),
    comments: [],
    commentsNext: k(null),
    blockedBy: k([]),
    readReason: null,
    ...over,
  };
}
const settings = { enabled: true, label: "bot:build" };

describe("issueFacts", () => {
  it("uses the latest label set and existing text-history ruling", async () => {
    const calls: string[] = [];
    const result = await issueFacts({
      view: view({
        applied: k([
          { label: "bot:build", accountId: k("17"), at: k("2026-01-01T00:00:00Z") },
          { label: "bot:build", accountId: k("23"), at: k("2026-01-01T01:00:00Z") },
        ]),
      }),
      row: null,
      roleOf: (id) => {
        calls.push(id);
        return Promise.resolve(
          id === "17"
            ? { ok: true as const, value: maintainer }
            : { ok: true as const, value: stranger },
        );
      },
      hailAccountIds: ["hail"],
      settings,
      parent: null,
      openPullRequest: { ok: true, value: "none" },
      now: new Date("2026-01-02T00:00:00Z"),
    });
    assert.deepEqual(result.facts.appliedBy, { ok: true, value: stranger });
    assert.deepEqual(calls, ["23", "17"]);
    assert.equal(result.facts.optInHistory.ok, true);
  });

  it("keeps unread role and history unread instead of treating them as a denial", async () => {
    const result = await issueFacts({
      view: view({ applied: u(), commentsNext: u() }),
      row: null,
      roleOf: () => Promise.resolve({ ok: false as const }),
      hailAccountIds: ["hail"],
      settings,
      parent: null,
      openPullRequest: { ok: true, value: "none" },
      now: new Date("2026-01-02T00:00:00Z"),
    });
    assert.deepEqual(result.facts.appliedBy, { ok: false });
    assert.deepEqual(result.facts.optInHistory, { ok: false });
  });

  const comment = (over: Partial<IssueCommentView> = {}): IssueCommentView => ({
    id: "31",
    authorId: k("17"),
    edited: k(false),
    editorId: u(),
    editedAt: u(),
    createdAt: k("2026-01-01T01:00:00Z"),
    text: k({ value: "Use the short name.", truncated: false }),
    minimized: k(false),
    ...over,
  });
  const promptOf = async (over: Partial<IssueView>, roleKnown = true) => {
    const { comments } = await issueFacts({
      view: view(over),
      row: null,
      roleOf: (id) =>
        Promise.resolve(
          roleKnown ? { ok: true, value: id === "17" ? maintainer : stranger } : { ok: false },
        ),
      hailAccountIds: ["hail"],
      settings,
      parent: null,
      openPullRequest: { ok: true, value: "none" },
      now: new Date("2026-01-02T00:00:00Z"),
    });
    if (!comments.ok) return "not read";
    const result = renderPlannerPrompt({
      template: "Fixed planner rules.",
      maxDataChars: 4_000,
      nonce: "issue_facts_test_1",
      issue: { title: "Example", description: "Example.", comments: comments.value },
    });
    return result.kind === "prompt" ? result.prompt.text : result.kind;
  };

  it("gives a prompt beside comments of deleted accounts, and leaves out what one edited", async () => {
    const text = await promptOf({
      comments: [
        comment(),
        comment({
          id: "32",
          authorId: k(null),
          text: k({ value: "Old noise.", truncated: false }),
        }),
        comment({
          id: "33",
          edited: k(true),
          editorId: k(null),
          text: k({ value: "Changed by nobody.", truncated: false }),
        }),
      ],
    });
    assert.match(text, /Use the short name/u);
    assert.doesNotMatch(text, /Old noise|Changed by nobody/u);
  });

  it("says that a comment was cut, when the source kept only its beginning", async () => {
    // The source keeps 4000 characters and the prompt shows fewer, so its own mark always applies.
    const text = k({ value: "x".repeat(4_000), truncated: true });
    assert.match(await promptOf({ comments: [comment({ text })] }), /TRUNCATED: \d+ characters/u);
  });

  it("does not plan without a comment that could not be read", async () => {
    assert.equal(await promptOf({ comments: [comment({ authorId: u() })] }), "unread");
    assert.equal(await promptOf({ comments: [comment({ edited: u() })] }), "unread");
    assert.equal(await promptOf({ comments: [comment()] }, false), "unread");
    assert.equal(await promptOf({ comments: [comment({ text: u() })] }), "not read");
    assert.equal(await promptOf({ comments: [comment()], commentsNext: k("page-2") }), "not read");
  });

  it("accepts only a Hail-created part with the exact parent marker", async () => {
    const buildPart = async (creator: string) =>
      issueFacts({
        view: view(),
        row: null,
        roleOf: () => Promise.resolve({ ok: true as const, value: maintainer }),
        hailAccountIds: ["hail"],
        settings,
        parent: {
          parentOpen: { ok: true, value: true },
          parentLabelOn: { ok: true, value: true },
          parentLabelBy: { ok: true, value: maintainer },
          labels: { ok: true, value: [] },
          parentMarker: "parent-marker",
          childCreatorId: { ok: true, value: creator },
          childMarker: { ok: true, value: "parent-marker" },
        },
        openPullRequest: { ok: true, value: "none" },
        now: new Date("2026-01-02T00:00:00Z"),
      });
    assert.equal(mayBuild((await buildPart("hail")).facts).outcome, "go");
    assert.equal(mayBuild((await buildPart("23")).facts).outcome, "stopped");
  });

  it("keeps a row dependency as an unread wait when parent facts do not name that issue", async () => {
    const result = await issueFacts({
      view: view(),
      row: {
        forge: "github",
        repoId: "42",
        repo: "octo-org/widgets",
        issue: 7,
        state: "waiting",
        reason: null,
        optedBy: "17",
        optedAt: new Date(0),
        textHash: null,
        textHashAt: null,
        plan: null,
        planNumber: 0,
        planDigest: null,
        planBase: null,
        ruling: null,
        acceptedCommentId: null,
        acceptedTextDigest: null,
        parts: [],
        unreadWaitAt: null,
        pullNumber: null,
        branch: null,
        marker: null,
        attempts: 0,
        parentIssue: 6,
        part: 2,
        waitsFor: 5,
        order: null,
        held: null,
        failure: null,
        completion: null,
        pullState: null,
        result: null,
        resultAt: null,
        resultFacts: null,
        placeWaitAt: null,
        place: null,
        badAnswers: 0,
        planTurn: null,
        turnsBegun: 0,
        runsLost: 0,
        replans: 0,
        buildTurn: null,
        buildBase: null,
        uncheckedSince: null,
        uncheckedTries: 0,
        round: 1,
        pullHistory: [],
        questionCommentId: null,
        questionAt: null,
        notices: [],
        nextTryAt: null,
        issueState: "open",
        issueReadAt: null,
        revision: 0,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
      roleOf: () => Promise.resolve({ ok: true as const, value: maintainer }),
      hailAccountIds: ["hail"],
      settings,
      parent: {
        parentOpen: { ok: true, value: true },
        parentLabelOn: { ok: true, value: true },
        parentLabelBy: { ok: true, value: maintainer },
        labels: { ok: true, value: [] },
        parentMarker: "marker",
        childCreatorId: { ok: true, value: "hail" },
        childMarker: { ok: true, value: "marker" },
        waitsFor: { number: 4, state: { ok: true, value: "done" } },
      },
      openPullRequest: { ok: true, value: "none" },
      now: new Date(0),
    });
    assert.deepEqual(result.rank.waitsFor, { number: 5, state: { ok: false } });
  });

  it("keeps parent consent unread when the parent open state is unread", async () => {
    const result = await issueFacts({
      view: view(),
      row: null,
      roleOf: () => Promise.resolve({ ok: true as const, value: maintainer }),
      hailAccountIds: ["hail"],
      settings,
      parent: {
        parentOpen: { ok: false },
        parentLabelOn: { ok: true, value: true },
        parentLabelBy: { ok: true, value: maintainer },
        labels: { ok: true, value: [] },
        parentMarker: "parent-marker",
        childCreatorId: { ok: true, value: "hail" },
        childMarker: { ok: true, value: "parent-marker" },
      },
      openPullRequest: { ok: true, value: "none" },
      now: new Date(0),
    });
    assert.deepEqual(result.facts.parentConsent, { ok: false });
  });
});
