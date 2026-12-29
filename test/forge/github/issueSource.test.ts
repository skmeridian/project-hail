import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GitHubApi } from "../../../src/forge/github/api.js";
import { TIMELINE_PAGES, createGitHubIssueSource } from "../../../src/forge/github/issueSource.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import { API, StubTransport, data } from "./stubTransport.js";

const repo = { forgeId: "github", slug: "octo-org/widgets", id: "42" };
const issue = {
  number: 7,
  title: "Widgets stick",
  body: "They should not.",
  state: "open",
  user: { id: 11 },
  labels: [{ name: "hail" }],
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-02T00:00:00Z",
};

function source(transport: StubTransport) {
  transport.onGraphql("timelineItems(", () =>
    data({
      repository: {
        issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
      },
    }),
  );
  return createGitHubIssueSource(new GitHubApi({ transport, apiUrl: API }));
}

function timeline(nodes: readonly unknown[], hasNextPage = false, endCursor: string | null = null) {
  return data({
    repository: {
      issue: { timelineItems: { pageInfo: { hasNextPage, endCursor }, nodes } },
    },
  });
}

/** GraphQL has no issue, so the editors stay unread and the REST read still succeeds. */
function noEditors(transport: StubTransport): void {
  transport.onGraphql("lastEditedAt", () => data({ repository: { issue: null } }));
}

function user(id: number, login = "alice") {
  return { __typename: "User", login, databaseId: id };
}

describe("GitHub issue reads", () => {
  it("lists open issues with a label and leaves pull requests out", async () => {
    const transport = new StubTransport();
    const link = `<${API}/repos/octo-org/widgets/issues?page=2>; rel="next"`;
    transport.on("GET", /\/repos\/octo-org\/widgets\/issues\?/, {
      json: [
        { ...issue, number: 7 },
        { number: 8, pull_request: { url: "https://forge.example/pull/8" } },
      ],
      headers: { Link: link },
    });
    const page = await source(transport).listOpen(repo, { label: "hail", limit: 2 });
    assert.deepEqual(
      page.issues.map((item) => item.number),
      [7],
    );
    assert.deepEqual(page.next, { known: true, value: "2" });
    assert.equal(page.issues[0]?.body.known, true);
    assert.equal(page.issues[0]?.repoId, "42");
    assert.match(transport.calls[0] ?? "", /state=open/u);
    assert.match(transport.calls[0] ?? "", /labels=hail/u);
    assert.match(transport.calls[0] ?? "", /per_page=2/u);
  });

  it("leaves out one entry it cannot read and counts it", async () => {
    const transport = new StubTransport();
    transport.on("GET", /\/issues\?/u, { json: [{ ...issue, number: "seven" }, issue, null] });
    const page = await source(transport).listOpen(repo, { label: "hail", limit: 3 });
    assert.deepEqual([page.issues.map((item) => item.number), page.unreadable], [[7], 2]);
  });

  it("treats a missing link as the last page and an unreadable one as unknown", async () => {
    const quiet = new StubTransport();
    quiet.on("GET", /\/issues\?/u, { json: [] });
    assert.deepEqual((await source(quiet).listOpen(repo, { label: "hail", limit: 1 })).next, {
      known: true,
      value: null,
    });
    const garbled = new StubTransport();
    garbled.on("GET", /\/issues\?/u, { json: [], headers: { link: "not a link" } });
    assert.deepEqual((await source(garbled).listOpen(repo, { label: "hail", limit: 1 })).next, {
      known: false,
    });
    await assert.rejects(
      source(quiet).listOpen(repo, { label: "hail,bug", limit: 1 }),
      (err: unknown) => {
        assert.ok(err instanceof HostError);
        return true;
      },
    );
    assert.equal(quiet.calls.length, 1);
  });

  it("reads the title editor and the label applier only from a complete timeline", async () => {
    const transport = new StubTransport();
    const base = `/repos/octo-org/widgets/issues/7`;
    transport.on("GET", base, { json: issue });
    transport.onGraphql("timelineItems(", () =>
      timeline([
        {
          __typename: "LabeledEvent",
          createdAt: "2026-12-01T01:00:00Z",
          actor: user(22),
          label: { name: "hail" },
        },
        { __typename: "RenamedTitleEvent", createdAt: "2026-12-01T04:00:00Z", actor: user(44) },
      ]),
    );
    transport.on("GET", `${base}/comments?per_page=30`, {
      json: [
        {
          id: 5,
          node_id: "IC_5",
          user: { id: 33 },
          created_at: "2026-12-01T02:00:00Z",
          updated_at: "2026-12-01T03:00:00Z",
        },
      ],
    });
    noEditors(transport);
    const read = await source(transport).read({ repo, number: 7 });
    assert.equal(read.kind, "issue");
    if (read.kind !== "issue") return;
    assert.equal(read.issue.repoId, "42");
    assert.deepEqual(read.issue.titleTouch, {
      editorId: { known: true, value: "44" },
      at: { known: true, value: "2026-12-01T04:00:00Z" },
    });
    assert.deepEqual(read.issue.bodyTouch, { editorId: { known: false }, at: { known: false } });
    assert.deepEqual(read.issue.bodyEdits, { known: false });
    assert.deepEqual(read.issue.titleRenames, {
      known: true,
      value: [
        {
          editorId: { known: true, value: "44" },
          at: { known: true, value: "2026-12-01T04:00:00Z" },
        },
      ],
    });
    assert.deepEqual(read.issue.blockedBy, { known: false });
    assert.deepEqual(read.issue.applied, {
      known: true,
      value: [
        {
          label: "hail",
          accountId: { known: true, value: "22" },
          at: { known: true, value: "2026-12-01T01:00:00Z" },
        },
      ],
    });
    const comment = read.issue.comments[0];
    assert.equal(comment?.authorId.known && comment.authorId.value, "33");
    assert.deepEqual(comment?.edited, { known: true, value: true });
    assert.deepEqual(comment?.editorId, { known: false });
    assert.deepEqual(transport.calls, [
      `GET ${base}`,
      "POST /graphql",
      `GET ${base}/comments?per_page=30`,
      "POST /graphql",
    ]);
    const timelineRequest = transport.requests.find((request) => {
      if (
        request.url?.endsWith("/graphql") !== true ||
        typeof request.body !== "object" ||
        request.body === null
      ) {
        return false;
      }
      return "query" in request.body && String(request.body["query"]).includes("timelineItems(");
    });
    const timelineQuery = String(
      (timelineRequest?.body as { readonly query?: string } | undefined)?.query ?? "",
    );
    assert.match(
      timelineQuery,
      /itemTypes: \[LABELED_EVENT, UNLABELED_EVENT, RENAMED_TITLE_EVENT\]/u,
    );
    assert.doesNotMatch(timelineQuery, /COMMENTED_EVENT/u);
  });

  it("does not treat a partial timeline, a missing body, or a nameless label as a no", async () => {
    const transport = new StubTransport();
    const base = `/repos/octo-org/widgets/issues/7`;
    transport.on("GET", base, {
      json: {
        number: issue.number,
        title: issue.title,
        state: issue.state,
        user: issue.user,
        created_at: issue.created_at,
        updated_at: issue.updated_at,
        labels: [{ color: "red" }],
      },
    });
    transport.onGraphql("timelineItems(", () =>
      timeline(
        [{ __typename: "RenamedTitleEvent", actor: user(44), createdAt: "2026-12-03T00:00:00Z" }],
        true,
        "cursor",
      ),
    );
    transport.on("GET", `${base}/comments?per_page=30`, { json: [] });
    noEditors(transport);
    const read = await source(transport).read({ repo, number: 7 });
    assert.equal(read.kind, "issue");
    if (read.kind !== "issue") return;
    assert.equal(read.issue.body.known, false);
    assert.equal(read.issue.labels.known, false);
    assert.equal(read.issue.titleTouch.editorId.known, false);
    assert.equal(read.issue.applied.known, false);
  });

  it("reports a missing issue as absent and a pull request as a pull, and asks nothing more", async () => {
    const missing = new StubTransport();
    missing.on("GET", /\/issues\/9$/u, new HostError("not_found", "gone"));
    assert.deepEqual(await source(missing).read({ repo, number: 9 }), { kind: "absent" });
    const pull = new StubTransport();
    pull.on("GET", /\/issues\/8$/u, { json: { ...issue, number: 8, pull_request: {} } });
    assert.deepEqual(await source(pull).read({ repo, number: 8 }), { kind: "pull" });
    assert.equal(pull.calls.length, 1);
  });

  it("keeps a null body as empty and a label with no event as unread", async () => {
    const transport = new StubTransport();
    const base = `/repos/octo-org/widgets/issues/7`;
    transport.on("GET", base, { json: { ...issue, body: null } });
    transport.on("GET", `${base}/timeline?per_page=100`, { json: [] });
    transport.on("GET", `${base}/comments?per_page=30`, {
      json: [
        {
          id: 6,
          node_id: "IC_6",
          user: null,
          created_at: "2026-12-01T02:00:00Z",
          updated_at: "2026-12-01T02:00:00Z",
        },
      ],
    });
    noEditors(transport);
    const read = await source(transport).read({ repo, number: 7 });
    assert.equal(read.kind, "issue");
    if (read.kind !== "issue") return;
    assert.deepEqual(read.issue.body, { known: true, value: "" });
    assert.deepEqual(read.issue.applied, {
      known: true,
      value: [{ label: "hail", accountId: { known: false }, at: { known: false } }],
    });
    assert.deepEqual(read.issue.comments[0]?.authorId, { known: true, value: null });
    assert.deepEqual(read.issue.comments[0]?.edited, { known: true, value: false });
    assert.deepEqual(read.issue.comments[0]?.editedAt, { known: false });
    assert.deepEqual(read.issue.comments[0]?.createdAt, {
      known: true,
      value: "2026-12-01T02:00:00Z",
    });
    assert.deepEqual(read.issue.comments[0]?.text, { known: false });
  });

  it("keeps a deleted comment author and editor as known null accounts", async () => {
    const transport = new StubTransport();
    const base = `/repos/octo-org/widgets/issues/7`;
    transport.on("GET", base, { json: issue });
    transport.on("GET", `${base}/timeline?per_page=100`, { json: [] });
    transport.on("GET", `${base}/comments?per_page=30`, {
      json: [
        {
          id: 17,
          node_id: "IC_17",
          user: null,
          body: "A comment",
          created_at: "2026-12-01T02:00:00Z",
          updated_at: "2026-12-01T03:00:00Z",
        },
        {
          id: 18,
          node_id: "IC_18",
          user: { login: "octocat" },
          body: "Another one",
          created_at: "2026-12-01T02:00:00Z",
          updated_at: "2026-12-01T03:00:00Z",
        },
      ],
    });
    transport.onGraphql("lastEditedAt", () =>
      data({
        repository: {
          issue: {
            lastEditedAt: null,
            author: user(11),
            editor: null,
          },
        },
        nodes: [
          {
            fullDatabaseId: "17",
            isMinimized: false,
            lastEditedAt: "2026-12-01T03:00:00Z",
            author: { __typename: "User", login: "ghost", databaseId: null },
            editor: null,
          },
          {
            fullDatabaseId: "18",
            isMinimized: false,
            lastEditedAt: "2026-12-01T03:00:00Z",
            author: user(11),
            editor: { __typename: "User", login: "octocat" },
          },
        ],
      }),
    );
    const result = await source(transport).read({ repo, number: 7 });
    assert.equal(result.kind, "issue");
    if (result.kind !== "issue") return;
    assert.deepEqual(result.issue.comments[0]?.authorId, { known: true, value: null });
    assert.deepEqual(result.issue.comments[0]?.editorId, { known: true, value: null });
    // An account without an id is not an answer, so it is not a deleted one.
    assert.deepEqual(result.issue.comments[1]?.authorId, { known: false });
    assert.deepEqual(result.issue.comments[1]?.editorId, { known: false });
  });

  it("bounds comment text and marks when the planner brief was cut", async () => {
    const transport = new StubTransport();
    const base = `/repos/octo-org/widgets/issues/7`;
    transport.on("GET", base, { json: issue });
    transport.on("GET", `${base}/timeline?per_page=100`, { json: [] });
    transport.on("GET", `${base}/comments?per_page=30`, {
      json: [
        {
          id: 9,
          body: "x".repeat(4_010),
          user: { id: 11 },
          created_at: "2026-12-01T02:00:00Z",
          updated_at: "2026-12-01T02:00:00Z",
        },
      ],
    });
    noEditors(transport);
    const read = await source(transport).read({ repo, number: 7 });
    assert.equal(read.kind, "issue");
    if (read.kind !== "issue") return;
    assert.deepEqual(read.issue.comments[0]?.text, {
      known: true,
      value: { value: "x".repeat(4_000), truncated: true },
    });
  });

  it("reads the body editor and the first page of comment editors from GraphQL", async () => {
    const transport = new StubTransport();
    const base = `/repos/octo-org/widgets/issues/7`;
    transport.on("GET", base, { json: issue });
    transport.on("GET", `${base}/timeline?per_page=100`, { json: [] });
    transport.on("GET", `${base}/comments?per_page=30`, {
      json: [
        {
          id: 5,
          node_id: "IC_5",
          user: { id: 33 },
          created_at: "2026-12-01T02:00:00Z",
          updated_at: "2026-12-01T03:00:00Z",
        },
        {
          id: 6,
          node_id: "IC_6",
          user: { id: 33 },
          created_at: "2026-12-01T02:00:00Z",
          updated_at: "2026-12-01T05:00:00Z",
        },
      ],
    });
    transport.onGraphql("lastEditedAt", (variables) => {
      assert.deepEqual(variables["comments"], ["IC_5", "IC_6"]);
      assert.equal(variables["owner"], "octo-org");
      assert.equal(variables["name"], "widgets");
      assert.equal(variables["number"], 7);
      return data({
        repository: {
          issue: {
            lastEditedAt: null,
            author: user(11),
            editor: null,
          },
        },
        nodes: [
          {
            fullDatabaseId: "5",
            isMinimized: false,
            lastEditedAt: null,
            author: user(33),
            editor: null,
          },
          {
            fullDatabaseId: "6",
            isMinimized: false,
            lastEditedAt: "2026-12-04T00:00:00Z",
            author: user(33),
            editor: user(55, "bob"),
          },
        ],
      });
    });
    const read = await source(transport).read({ repo, number: 7 });
    assert.equal(read.kind, "issue");
    if (read.kind !== "issue") return;
    assert.deepEqual(read.issue.bodyTouch, {
      editorId: { known: true, value: "11" },
      at: { known: true, value: "2026-12-01T00:00:00Z" },
    });
    assert.deepEqual(read.issue.bodyEdits, { known: false });
    assert.deepEqual(read.issue.comments[0], {
      id: "5",
      authorId: { known: true, value: "33" },
      edited: { known: true, value: false },
      editorId: { known: true, value: "33" },
      editedAt: { known: false },
      createdAt: { known: true, value: "2026-12-01T02:00:00Z" },
      text: { known: false },
      minimized: { known: true, value: false },
    });
    assert.deepEqual(read.issue.comments[1]?.editorId, { known: true, value: "55" });
    assert.deepEqual(read.issue.comments[1]?.editedAt, {
      known: true,
      value: "2026-12-04T00:00:00Z",
    });
    assert.deepEqual(read.issue.blockedBy, { known: false });
  });

  it("leaves a disagreeing author, a non-user editor, and a failed query unread", async () => {
    const base = `/repos/octo-org/widgets/issues/7`;
    const rest = (transport: StubTransport): void => {
      transport.on("GET", base, { json: issue });
      transport.on("GET", `${base}/timeline?per_page=100`, { json: [] });
      transport.on("GET", `${base}/comments?per_page=30`, { json: [] });
    };
    const mismatch = new StubTransport();
    rest(mismatch);
    mismatch.onGraphql("lastEditedAt", () =>
      data({
        repository: {
          issue: {
            lastEditedAt: null,
            author: user(99),
            editor: null,
          },
        },
        nodes: [],
      }),
    );
    const mismatched = await source(mismatch).read({ repo, number: 7 });
    assert.equal(mismatched.kind, "issue");
    if (mismatched.kind !== "issue") return;
    assert.deepEqual(mismatched.issue.bodyTouch, {
      editorId: { known: false },
      at: { known: true, value: "2026-12-01T00:00:00Z" },
    });

    const edited = new StubTransport();
    rest(edited);
    edited.onGraphql("lastEditedAt", () =>
      data({
        repository: {
          issue: {
            lastEditedAt: "2026-12-03T00:00:00Z",
            author: user(11),
            editor: { __typename: "Organization", login: "octo-org", databaseId: 7 },
          },
        },
        nodes: [],
      }),
    );
    const editedRead = await source(edited).read({ repo, number: 7 });
    assert.equal(editedRead.kind, "issue");
    if (editedRead.kind !== "issue") return;
    assert.deepEqual(editedRead.issue.bodyTouch, {
      editorId: { known: false },
      at: { known: true, value: "2026-12-03T00:00:00Z" },
    });

    const refused = new StubTransport();
    rest(refused);
    refused.onGraphql("lastEditedAt", () => new HostError("validation", "no"));
    const kept = await source(refused).read({ repo, number: 7 });
    assert.equal(kept.kind, "issue");
    if (kept.kind !== "issue") return;
    assert.deepEqual(kept.issue.bodyTouch, { editorId: { known: false }, at: { known: false } });

    const limited = new StubTransport();
    rest(limited);
    limited.onGraphql(
      "lastEditedAt",
      () => new RateLimited("slow", "secondary", new Date("2026-12-28T00:00:00Z")),
    );
    await assert.rejects(source(limited).read({ repo, number: 7 }), RateLimited);
    const later = new StubTransport();
    rest(later);
    later.onGraphql("lastEditedAt", () => new HostError("transient", "later"));
    await assert.rejects(source(later).read({ repo, number: 7 }), (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.kind, "transient");
      return true;
    });
  });

  it("reads the editors of a later page of comments too", async () => {
    const transport = new StubTransport();
    const base = `/repos/octo-org/widgets/issues/7`;
    transport.on("GET", base, { json: issue });
    transport.on("GET", `${base}/timeline?per_page=100`, { json: [] });
    transport.on("GET", `${base}/comments?per_page=30&page=2`, {
      json: [
        {
          id: 5,
          node_id: "IC_5",
          user: { id: 33 },
          created_at: "2026-12-01T02:00:00Z",
          updated_at: "2026-12-01T02:00:00Z",
        },
      ],
    });
    transport.onGraphql("lastEditedAt", () =>
      data({
        repository: {
          issue: {
            lastEditedAt: "2026-12-03T00:00:00Z",
            author: user(11),
            editor: user(44, "bob"),
          },
        },
        nodes: [
          {
            fullDatabaseId: "5",
            isMinimized: false,
            lastEditedAt: "2026-12-04T00:00:00Z",
            author: user(33),
            editor: user(55, "bob"),
          },
        ],
      }),
    );
    const read = await source(transport).read({ repo, number: 7 }, { commentCursor: "2" });
    assert.equal(read.kind, "issue");
    if (read.kind !== "issue") return;
    assert.deepEqual(read.issue.bodyTouch.editorId, { known: true, value: "44" });
    assert.deepEqual(read.issue.comments[0]?.editorId, { known: true, value: "55" });
    assert.deepEqual(read.issue.comments[0]?.edited, { known: true, value: true });
  });

  it("reads every title rename, and leaves them unread when the timeline does not finish", async () => {
    const base = `/repos/octo-org/widgets/issues/7`;
    const both = new StubTransport();
    both.on("GET", base, { json: issue });
    both.onGraphql("timelineItems(", (_variables, call) =>
      call === 1
        ? timeline(
            [
              {
                __typename: "RenamedTitleEvent",
                createdAt: "2026-12-01T04:00:00Z",
                actor: user(44),
              },
            ],
            true,
            "cursor-one",
          )
        : timeline([
            {
              __typename: "RenamedTitleEvent",
              createdAt: "2026-12-03T00:00:00Z",
              actor: user(55, "bob"),
            },
          ]),
    );
    both.on("GET", `${base}/comments?per_page=30`, { json: [] });
    noEditors(both);
    const read = await source(both).read({ repo, number: 7 });
    assert.equal(read.kind, "issue");
    if (read.kind !== "issue") return;
    assert.deepEqual(read.issue.titleTouch, {
      editorId: { known: true, value: "55" },
      at: { known: true, value: "2026-12-03T00:00:00Z" },
    });
    assert.deepEqual(read.issue.titleRenames, {
      known: true,
      value: [
        {
          editorId: { known: true, value: "44" },
          at: { known: true, value: "2026-12-01T04:00:00Z" },
        },
        {
          editorId: { known: true, value: "55" },
          at: { known: true, value: "2026-12-03T00:00:00Z" },
        },
      ],
    });

    const endless = new StubTransport();
    endless.on("GET", base, { json: issue });
    endless.onGraphql("timelineItems(", () => timeline([], true, "cursor"));
    endless.on("GET", `${base}/comments?per_page=30`, { json: [] });
    noEditors(endless);
    const cut = await source(endless).read({ repo, number: 7 });
    assert.equal(cut.kind, "issue");
    if (cut.kind !== "issue") return;
    assert.equal(cut.issue.titleRenames.known, false);
    assert.equal(cut.issue.titleTouch.editorId.known, false);
    assert.equal(cut.issue.readReason, "timeline-too-large");
    const timelineCalls = endless.requests.filter((request) => {
      if (
        request.url?.endsWith("/graphql") !== true ||
        typeof request.body !== "object" ||
        request.body === null
      ) {
        return false;
      }
      return "query" in request.body && String(request.body["query"]).includes("timelineItems(");
    });
    assert.equal(timelineCalls.length, TIMELINE_PAGES);
  });

  it("reads one page of body edits and says when that page is unfinished", async () => {
    const base = `/repos/octo-org/widgets/issues/7`;
    const rest = (transport: StubTransport): void => {
      transport.on("GET", base, { json: issue });
      transport.on("GET", `${base}/timeline?per_page=100`, { json: [] });
      transport.on("GET", `${base}/comments?per_page=30`, { json: [] });
    };
    const transport = new StubTransport();
    rest(transport);
    transport.onGraphql("userContentEdits(first: 100)", () =>
      data({
        repository: {
          issue: {
            lastEditedAt: "2026-12-04T00:00:00Z",
            author: user(11),
            editor: user(55, "bob"),
            userContentEdits: {
              pageInfo: { hasNextPage: false },
              nodes: [
                { editedAt: "2026-12-04T00:00:00Z", editor: user(55, "bob") },
                { editedAt: "2026-12-03T00:00:00Z", editor: user(44, "alice") },
              ],
            },
          },
        },
        nodes: [],
      }),
    );
    const read = await source(transport).read({ repo, number: 7 });
    assert.equal(read.kind, "issue");
    if (read.kind !== "issue") return;
    assert.deepEqual(read.issue.bodyEdits, {
      known: true,
      value: {
        complete: true,
        lastEditedAt: "2026-12-04T00:00:00Z",
        edits: [
          {
            editorId: { known: true, value: "55" },
            at: { known: true, value: "2026-12-04T00:00:00Z" },
          },
          {
            editorId: { known: true, value: "44" },
            at: { known: true, value: "2026-12-03T00:00:00Z" },
          },
        ],
      },
    });
    const query = transport.requests.find((request) => {
      if (
        request.url?.endsWith("/graphql") !== true ||
        typeof request.body !== "object" ||
        request.body === null
      ) {
        return false;
      }
      return "query" in request.body && String(request.body["query"]).includes("userContentEdits");
    });
    assert.equal(typeof query?.body, "object");
    assert.match(
      String((query?.body as { query?: string } | undefined)?.query),
      /userContentEdits\(first: 100\)/u,
    );

    const more = new StubTransport();
    rest(more);
    more.onGraphql("userContentEdits(first: 100)", () =>
      data({
        repository: {
          issue: {
            lastEditedAt: "2026-12-04T00:00:00Z",
            author: user(11),
            editor: user(55, "bob"),
            userContentEdits: {
              pageInfo: { hasNextPage: true },
              nodes: [{ editedAt: "2026-12-04T00:00:00Z", editor: user(55, "bob") }],
            },
          },
        },
        nodes: [],
      }),
    );
    const unfinished = await source(more).read({ repo, number: 7 });
    assert.equal(unfinished.kind, "issue");
    if (unfinished.kind !== "issue") return;
    assert.equal(unfinished.issue.bodyEdits.known, true);
    if (!unfinished.issue.bodyEdits.known) return;
    assert.equal(unfinished.issue.bodyEdits.value.complete, false);
  });
});
