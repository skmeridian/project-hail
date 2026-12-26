import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, isHostError } from "../../../src/forge/types.js";
import { setup } from "./hostSetup.js";
import { BASE, HEAD, page, pr } from "./restFixtures.js";
import { data } from "./stubTransport.js";

const target = { kind: "pr", ...pr } as const;

describe("GitHub edit history", () => {
  const subject = (extra: Record<string, unknown>): ReturnType<typeof data> =>
    data({
      repository: {
        issueOrPullRequest: {
          author: { __typename: "User", login: "alice" },
          editor: null,
          lastEditedAt: null,
          timelineItems: { nodes: [] },
          ...extra,
        },
      },
    });

  it("names the author for text that was never changed", async () => {
    const { transport, host } = setup();
    transport.onGraphql("RENAMED_TITLE_EVENT", () => subject({}));
    const alice = { login: "alice", isBot: false };
    assert.deepEqual(await host.editHistory.lastEditors(target), { body: alice, title: alice });
  });

  it("names the last editor, and nobody when the editor is gone", async () => {
    const { transport, host } = setup();
    transport.onGraphql("RENAMED_TITLE_EVENT", (_variables, call) =>
      subject({
        lastEditedAt: "2026-01-03T00:00:00Z",
        editor: call === 1 ? { __typename: "User", login: "mallory" } : null,
        timelineItems: { nodes: [{ actor: { __typename: "Bot", login: "renamer" } }] },
      }),
    );
    assert.deepEqual(await host.editHistory.lastEditors(target), {
      body: { login: "mallory", isBot: false },
      title: { login: "renamer[bot]", isBot: true },
    });
    assert.equal((await host.editHistory.lastEditors(target)).body, null);
  });

  it("finds the latest time a label was added", async () => {
    const { transport, host } = setup();
    transport.onGraphql("LABELED_EVENT", () =>
      data({
        repository: {
          issueOrPullRequest: {
            labels: { pageInfo: { hasNextPage: false }, nodes: [] },
            timelineItems: page([
              { createdAt: "2026-01-02T00:00:00Z", label: { name: "bot" } },
              { createdAt: "2026-01-05T00:00:00Z", label: { name: "Bot" } },
              { createdAt: "2026-01-09T00:00:00Z", label: { name: "docs" } },
            ]),
          },
        },
      }),
    );
    assert.equal(await host.editHistory.labelAddedAt(target, "bot"), "2026-01-05T00:00:00Z");
    assert.equal(await host.editHistory.labelAddedAt(target, "absent"), null);
  });

  it("names who last requested one account as a reviewer", async () => {
    const { transport, host } = setup();
    const asked = (at: string, login: string, id: number, reviewer: number): unknown => ({
      createdAt: at,
      actor: {
        __typename: login.endsWith("[bot]") ? "Bot" : "User",
        login: login.replace(/\[bot\]$/u, ""),
        databaseId: id,
      },
      requestedReviewer: { databaseId: reviewer },
    });
    transport.onGraphql("REVIEW_REQUESTED_EVENT", () =>
      data({
        repository: {
          pullRequest: {
            timelineItems: page([
              asked("2026-01-02T00:00:00Z", "bob", 1003, 9001),
              { createdAt: "2026-01-02T00:00:01Z", actor: null, requestedReviewer: {} },
              asked("2026-01-03T00:00:00Z", "alice", 1001, 9001),
              asked("2026-01-04T00:00:00Z", "builder-bot[bot]", 9001, 4000),
            ]),
          },
        },
      }),
    );
    const grant = await host.editHistory.reviewRequestedBy(target, "9001");
    assert.equal(grant?.actor.id, "1001");
    assert.equal(grant?.actor.login, "alice");
    assert.equal(grant?.at, "2026-01-03T00:00:00Z");
    const byBot = await host.editHistory.reviewRequestedBy(target, "4000");
    assert.equal(byBot?.actor.id, "9001");
    assert.equal(byBot?.actor.isBot, true);
    assert.equal(await host.editHistory.reviewRequestedBy(target, "9002"), null);
  });
});

describe("GitHub label consent record", () => {
  const event = (at: string, name: string, actor: unknown): unknown => ({
    createdAt: at,
    label: { name },
    actor,
  });
  const bob = { __typename: "User", login: "bob", databaseId: 102 };
  const mallory = { __typename: "User", login: "mallory", databaseId: 103 };
  const reply = (
    labels: string[],
    events: unknown[],
    moreLabels = false,
  ): ReturnType<typeof data> =>
    data({
      repository: {
        issueOrPullRequest: {
          labels: {
            pageInfo: { hasNextPage: moreLabels },
            nodes: labels.map((name) => ({ name })),
          },
          timelineItems: page(events),
        },
      },
    });

  it("names the account and time of the latest application of a present label", async () => {
    const { transport, host } = setup();
    transport.onGraphql("LABELED_EVENT", () =>
      reply(
        ["Bot", "docs"],
        [
          event("2026-01-02T00:00:00Z", "bot", mallory),
          event("2026-01-05T00:00:00Z", "bot", bob),
          event("2026-01-09T00:00:00Z", "docs", mallory),
        ],
      ),
    );
    assert.deepEqual(await host.editHistory.labelAppliedBy(target, "bot"), {
      actor: { login: "bob", id: "102", isBot: false },
      at: "2026-01-05T00:00:00Z",
    });
    assert.equal(transport.writes.length, 0);
  });

  it("grants nothing when the label is gone, unrecorded or added by a vanished account", async () => {
    const cases: [string[], unknown[]][] = [
      [[], [event("2026-01-05T00:00:00Z", "bot", bob)]],
      [["bot"], []],
      [
        ["bot"],
        [event("2026-01-02T00:00:00Z", "bot", bob), event("2026-01-05T00:00:00Z", "bot", null)],
      ],
      [["bot"], [event("2026-01-05T00:00:00Z", "bot", { __typename: "User", login: "bob" })]],
    ];
    for (const [labels, events] of cases) {
      const { transport, host } = setup();
      transport.onGraphql("LABELED_EVENT", () => reply(labels, events));
      assert.equal(await host.editHistory.labelAppliedBy(target, "bot"), null);
    }
  });

  it("throws instead of guessing when the record is ambiguous or incomplete", async () => {
    const tie = setup();
    tie.transport.onGraphql("LABELED_EVENT", () =>
      reply(
        ["bot"],
        [event("2026-01-05T00:00:00Z", "bot", bob), event("2026-01-05T00:00:00Z", "bot", mallory)],
      ),
    );
    await assert.rejects(tie.host.editHistory.labelAppliedBy(target, "bot"), (err) =>
      isHostError(err, "validation"),
    );

    const manyLabels = setup();
    manyLabels.transport.onGraphql("LABELED_EVENT", () => reply(["bot"], [], true));
    await assert.rejects(manyLabels.host.editHistory.labelAppliedBy(target, "bot"), (err) =>
      isHostError(err, "truncated"),
    );

    const failing = setup();
    failing.transport.onGraphql(
      "LABELED_EVENT",
      () => new HostError("transient", "bad gateway", 502),
    );
    await assert.rejects(failing.host.editHistory.labelAppliedBy(target, "bot"), (err) =>
      isHostError(err, "transient"),
    );
  });
});

describe("GitHub checks at a pull request head", () => {
  const rollup = (oid: string, nodes: unknown[] | null): ReturnType<typeof data> =>
    data({
      repository: {
        pullRequest: {
          headRefOid: HEAD,
          baseRefOid: BASE,
          commits: {
            nodes: [
              {
                commit: {
                  oid,
                  statusCheckRollup: nodes === null ? null : { contexts: page(nodes) },
                },
              },
            ],
          },
        },
      },
    });

  it("marks required checks and carries source and attempt", async () => {
    const { transport, host } = setup();
    transport.onGraphql("object(expression", () =>
      data({
        repository: {
          head: { __typename: "Blob", oid: "2".repeat(40) },
          base: { __typename: "Blob", oid: "2".repeat(40) },
        },
      }),
    );
    transport.onGraphql("statusCheckRollup", (variables) => {
      assert.equal(variables["number"], 7);
      return rollup(HEAD, [
        {
          __typename: "CheckRun",
          databaseId: 1,
          name: "ci",
          status: "COMPLETED",
          conclusion: "STARTUP_FAILURE",
          startedAt: "2026-01-02T00:00:00Z",
          completedAt: "2026-01-02T00:01:00Z",
          permalink: "https://forge.example/octo-org/widgets/runs/1",
          isRequired: true,
          checkSuite: {
            databaseId: 500,
            app: { databaseId: 11, slug: "widget-ci" },
            workflowRun: { runAttempt: 2, file: { path: ".github/workflows/ci.yml" } },
          },
        },
        {
          __typename: "StatusContext",
          context: "license",
          state: "EXPECTED",
          createdAt: "2026-01-02T00:00:00Z",
          targetUrl: null,
          isRequired: true,
          creator: null,
        },
      ]);
    });
    const { headSha, checks } = await host.checks.atPullRequestHead(pr);
    assert.equal(headSha, HEAD);
    assert.deepEqual(
      checks.map((check) => [
        check.name,
        check.status,
        check.conclusion,
        check.required,
        check.runAttempt,
      ]),
      [
        ["ci", "completed", "failure", true, 2],
        ["license", "queued", undefined, true, undefined],
      ],
    );
    assert.equal(checks[0]?.sourceId, "app:11:workflow:.github/workflows/ci.yml");
    assert.equal(checks[0]?.workflowMatchesBase, true);
    assert.equal(checks[0]?.source, "widget-ci");
  });

  it("returns no checks when nothing reported, and refuses a head that moved mid-read", async () => {
    const quiet = setup();
    quiet.transport.onGraphql("statusCheckRollup", () => rollup(HEAD, null));
    assert.deepEqual(await quiet.host.checks.atPullRequestHead(pr), { headSha: HEAD, checks: [] });

    const moved = setup();
    moved.transport.onGraphql("statusCheckRollup", () => rollup(BASE, []));
    await assert.rejects(moved.host.checks.atPullRequestHead(pr), (err) =>
      isHostError(err, "transient"),
    );
  });
});
