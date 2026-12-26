import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GitHubApi } from "../../../src/forge/github/api.js";
import { createEditHistory } from "../../../src/forge/github/editHistory.js";
import { createPullRequestReads } from "../../../src/forge/github/pulls.js";
import { HostError, RateLimited, isHostError } from "../../../src/forge/types.js";
import type { Actor, BodyRevision } from "../../../src/forge/types.js";
import { assessBody } from "../../../src/pipeline/trust.js";
import { R, pr, pullJson } from "./restFixtures.js";
import { API, StubTransport, data } from "./stubTransport.js";
import type { StubReply } from "./stubTransport.js";

const BODY = "Adds a widget.\r\n\r\nSpec: docs/widget.md\r\n";
const EDITED = "2026-01-02T00:00:00Z";
const OPENED = "2026-01-01T00:00:00Z";
const edits = (nodes: readonly Record<string, unknown>[], totalCount = nodes.length): unknown => ({
  ...{ totalCount, nodes: nodes.map((edit) => ({ deletedAt: null, ...edit })) },
});
const account = (login: string, databaseId?: number, type = "User"): unknown => ({
  __typename: type,
  login,
  ...(databaseId === undefined ? {} : { databaseId }),
});
const alice = account("alice", 101);
const bob = account("bob", 102);

function untouched(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...{ body: BODY, lastEditedAt: null, author: alice, editor: null },
    userContentEdits: { totalCount: 0, nodes: [] },
    ...overrides,
  };
}

function editedBy(editor: unknown, overrides: Record<string, unknown> = {}): unknown {
  return untouched({
    ...{ lastEditedAt: EDITED, editor },
    userContentEdits: edits([
      { editedAt: EDITED, editor, diff: BODY },
      { editedAt: OPENED, editor: alice, diff: "Adds a widget." },
    ]),
    ...overrides,
  });
}

interface Read {
  /** `"unknown"` when the adapter says undefined. */
  readonly editor: Actor | null | "unknown";
  readonly revisions: readonly BodyRevision[] | undefined;
  /** The `Spec:` lines a policy that trusts only accounts 101 and 102 takes from the body. */
  readonly specLines: readonly string[];
  readonly graphqlCalls: number;
}

async function read(
  reply: StubReply | HostError,
  body = BODY,
  options?: { readonly anyText: boolean },
): Promise<Read> {
  const transport = new StubTransport();
  const user = { login: "alice", id: 101, type: "User" };
  transport.on("GET", `${R}/pulls/7`, { json: pullJson({ body, user }) });
  transport.on("POST", /graphql/u, reply);
  const api = new GitHubApi({ transport, apiUrl: API });
  const pull = await createPullRequestReads(api).get(pr);
  assert.equal(transport.requests.length, 1, "reading the pull request itself never asks");
  const { editor, revisions } = await createEditHistory(api).bodyHistory(pull, options);
  const { specLines } = assessBody(
    {
      ...{ body: pull.body, author: pull.author, stored: null },
      lastEditor: editor ?? null,
      editHistoryKnown: editor !== undefined,
      ...(revisions === undefined ? {} : { revisions }),
    },
    {
      trustedAuthors: [
        { login: "alice", id: "101" },
        { login: "bob", id: "102" },
      ],
      selfAccounts: [],
    },
  );
  return {
    editor: editor === undefined ? "unknown" : editor,
    revisions,
    specLines,
    graphqlCalls: transport.requests.filter((request) => request.method === "POST").length,
  };
}

const node = (pullRequest: unknown): StubReply => data({ repository: { pullRequest } });

describe("GitHub pull requests: who last edited the body", () => {
  it("lets the author's own text stand when nobody edited it", async () => {
    const result = await read(node(untouched()));
    assert.equal(result.editor, null);
    assert.deepEqual(result.specLines, ["docs/widget.md"]);
  });

  it("reports the last editor with the account id", async () => {
    const result = await read(node(editedBy(bob)));
    assert.deepEqual(result.editor, { login: "bob", id: "102", isBot: false });
    assert.deepEqual(result.specLines, ["docs/widget.md"]);
  });

  it("gives a stranger no trust, not even under a trusted login", async () => {
    const result = await read(node(editedBy(account("alice", 999))));
    assert.deepEqual(result.editor, { login: "alice", id: "999", isBot: false });
    assert.deepEqual(result.specLines, []);
  });

  it("takes the same text with other line endings for the same text", async () => {
    const result = await read(node(untouched({ body: BODY.replaceAll("\r\n", "\n") })));
    assert.equal(result.editor, null);
  });

  it("reports an app as the bot it is, which instructs nobody", async () => {
    const result = await read(node(editedBy(account("helper", 102, "Bot"))));
    assert.deepEqual(result.editor, { login: "helper[bot]", id: "102", isBot: true });
    assert.deepEqual(result.specLines, []);
  });

  it("gives every version, newest first, with the author's own text last", async () => {
    const opened = await read(node(untouched()));
    assert.deepEqual(
      opened.revisions?.map(({ body, editor }) => [body, editor?.id]),
      [[BODY, "101"]],
    );
    const edited = await read(node(editedBy(bob)));
    assert.deepEqual(
      edited.revisions?.map(({ body, editor, editedAt }) => [body, editor?.id, editedAt]),
      [
        [BODY, "102", EDITED],
        ["Adds a widget.", "101", OPENED],
      ],
    );
    const gone = edits([
      { editedAt: EDITED, editor: bob, diff: BODY },
      { editedAt: "2026-01-01T12:00:00Z", editor: null, diff: BODY },
      { editedAt: OPENED, editor: alice, diff: "Adds a widget." },
    ]);
    const unnamed = await read(node(editedBy(bob, { userContentEdits: gone })));
    assert.equal(unnamed.revisions?.[1]?.editor, null);
    assert.deepEqual(unnamed.specLines, [], "nobody knows who wrote the line");
  });

  it("gives no versions, and so takes no line, when they are not all there", async () => {
    const newest = { editedAt: EDITED, editor: bob, diff: BODY };
    const first = { editedAt: OPENED, editor: alice, diff: "Adds a widget." };
    const incomplete: Record<string, unknown> = {
      "more versions than were read": edits([newest, first], 101),
      "a deleted version": edits([newest, { ...first, deletedAt: EDITED, diff: null }]),
      "a deleted version with its text": edits([newest, { ...first, deletedAt: EDITED }]),
      "a version without a text": edits([newest, { ...first, diff: null }]),
      "a newest version that is a summary": edits([{ ...newest, diff: "+Spec: docs/w" }, first]),
      "a newest version that was cut": edits([{ ...newest, diff: BODY.slice(0, -6) }, first]),
    };
    for (const [what, userContentEdits] of Object.entries(incomplete)) {
      const result = await read(node(editedBy(bob, { userContentEdits })));
      assert.equal(result.revisions, undefined, what);
      assert.notEqual(result.editor, "unknown", what);
      assert.deepEqual(result.specLines, [], what);
    }
  });

  it("gives no versions when the oldest is not the text that the author opened with", async () => {
    const newest = { editedAt: EDITED, editor: bob, diff: BODY };
    const first = { editedAt: OPENED, editor: alice, diff: BODY };
    const missing: Record<string, unknown> = {
      // The author's line would pass for one of bob, who is trusted.
      "only the edit is on record": edits([newest]),
      "the opener's account is gone": edits([newest, { ...first, editor: null }]),
      "another account has the author's login": edits([
        newest,
        { ...first, editor: account("alice", 999) },
      ]),
    };
    for (const [what, userContentEdits] of Object.entries(missing)) {
      const result = await read(node(editedBy(bob, { userContentEdits })));
      assert.equal(result.revisions, undefined, what);
      assert.deepEqual(result.specLines, [], what);
    }
    const whole = await read(node(editedBy(bob, { userContentEdits: edits([newest, first]) })));
    assert.deepEqual(whole.specLines, ["docs/widget.md"]);
  });

  it("asks about a body without instructions only when told to", async () => {
    const body = "Adds a widget.";
    const reply = node(editedBy(bob, { body }));
    assert.deepEqual([(await read(reply, body)).graphqlCalls], [0]);
    const told = await read(reply, body, { anyText: true });
    assert.deepEqual(
      [told.graphqlCalls, told.editor],
      [1, { login: "bob", id: "102", isBot: false }],
    );
  });

  it("throws when asking again later can help", async () => {
    await assert.rejects(read(new HostError("transient", "invented")), (error) =>
      isHostError(error, "transient"),
    );
    const limited = new RateLimited("invented", "primary", new Date(0));
    await assert.rejects(read(limited), (error) => error === limited);
  });

  const unknown: Record<string, StubReply | HostError> = {
    "an editor whose account is gone or hidden": node(editedBy(null)),
    "an editor without an account id": node(editedBy(account("bob"))),
    "an edit by an organisation": node(editedBy(account("octo-org", 102, "Organization"))),
    "a body that was edited after it was read": node(
      editedBy(bob, { body: "Spec: docs/other.md\r\n" }),
    ),
    "an edit newer than the one the editor belongs to": node(
      editedBy(bob, {
        userContentEdits: {
          totalCount: 3,
          nodes: [{ editedAt: "2026-01-03T00:00:00Z", editor: bob }],
        },
      }),
    ),
    "a newest edit by someone else": node(
      editedBy(bob, {
        userContentEdits: { totalCount: 2, nodes: [{ editedAt: EDITED, editor: alice }] },
      }),
    ),
    "an edit list that names no edit time": node(
      untouched({ userContentEdits: { totalCount: 1, nodes: [] } }),
    ),
    "an editor without an edit time": node(untouched({ editor: bob })),
    "an author whose account is gone": node(untouched({ author: null })),
    "an author under the same login with another id": node(
      untouched({ author: account("alice", 999) }),
    ),
    "an answer that lacks a field": node({ body: BODY, author: alice, editor: null }),
    "an answer with data and errors": {
      json: {
        data: { repository: { pullRequest: untouched() } },
        errors: [{ type: "FORBIDDEN", message: "invented" }],
      },
    },
    "no such pull request": node(null),
    "a read that is refused": new HostError("forbidden", "invented"),
  };
  for (const [name, reply] of Object.entries(unknown)) {
    it(`says nothing, and trusts nothing, for ${name}`, async () => {
      const result = await read(reply);
      assert.equal(result.editor, "unknown");
      assert.deepEqual(result.specLines, []);
      assert.equal(result.graphqlCalls, 1);
    });
  }

  it("asks only when the body holds a line that could instruct", async () => {
    for (const body of [
      "",
      "Adds a widget. See the Spec: section.",
      "> Spec: docs/widget.md",
      "```\nSpec: docs/widget.md\n```",
      "<!-- Spec: docs/widget.md -->",
    ]) {
      const result = await read(node(untouched({ body })), body);
      assert.deepEqual([result.graphqlCalls, result.editor], [0, "unknown"], body);
    }
    assert.equal((await read(node(untouched()))).graphqlCalls, 1);
  });
});
