import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { StoredShadowDecision } from "../../../src/core/shadowDecisions.js";
import type { ShadowListEntry } from "../../../src/core/shadowDecisionList.js";
import { storyJson } from "../../../src/cli/shadowStoryJson.js";
import { storyText } from "../../../src/cli/shadowStoryText.js";
import { readStories, storiesOf } from "../../../src/pipeline/stores/shadowStory.js";
import type { StoryReview, StoryRows } from "../../../src/pipeline/stores/shadowStory.js";

const minute = (n: number): Date => new Date(Date.UTC(2031, 2, 4, 6, n));
const review = (commit: string, at: number, source = "internal"): StoryReview => ({
  ...{ kind: "review", commit, source, verdict: "changes", runner: "checker" },
  ...{ summary: "", findings: [], at: minute(at) },
});
const patch = (commit: string, remote: string, at: number) => ({
  ...{ commit, remote, files: [], fileCount: 0, hasPatch: true, at: minute(at) },
});
const decision = (headSha: string, commitSha: string, at: number): StoredShadowDecision => ({
  ...{ threadKey: "octo-org/widgets#1", headSha, commitSha, outcome: "would-merge-if" },
  ...{ because: [], onlyIf: [], review: null, external: null, resolvedByFix: 0, notice: null },
  ...{ firstAt: minute(at), decidedAt: minute(at), decisions: 1 },
});
const NONE: StoryRows = {
  ...{ currentHead: "new", decisions: [], reviews: [], rounds: [], patches: [], comments: [] },
  ...{ writes: [], kept: [], unkept: [] },
};
const said = (rows: Partial<StoryRows>) =>
  storiesOf({ ...NONE, ...rows }).map(({ head, decision: made, steps, comments }) => ({
    head,
    decided: made !== null,
    steps: steps.map((step) => `${step.kind} ${step.commit ?? "-"}`),
    comments: comments.map(({ text }) => text),
  }));

describe("the story of a pull request in shadow mode", () => {
  it("puts each held-back write at its commit in the order of time, and a push for each stored fix", () => {
    const stories = storiesOf({
      ...NONE,
      rounds: [
        { from: "new", made: "fix1", at: minute(2) },
        { from: "fix1", made: null, at: minute(5) },
      ],
      patches: [patch("fix1", "new", 2)],
      writes: [
        { kind: "resolve-thread", target: null, head: "fix1", at: minute(3) },
        { kind: "ask-reviewer", target: "second-opinion", head: "new", at: minute(1) },
        { kind: "merge", target: null, head: "old", at: minute(0) },
      ],
    });
    assert.deepEqual(
      stories.map(({ head, writes }) => [head, writes]),
      [
        [
          "new",
          [
            { kind: "ask-reviewer", target: "second-opinion", at: minute(1) },
            { kind: "push", target: "fix1", at: minute(2) },
            { kind: "resolve-thread", target: null, at: minute(3) },
          ],
        ],
        ["old", [{ kind: "merge", target: null, at: minute(0) }]],
      ],
    );
  });

  it("follows each fix to its review, and gives a stored commit no story of its own", () => {
    const stories = said({
      decisions: [decision("new", "fix2", 9)],
      reviews: [
        review("new", 1),
        review("fix1", 3, "internal-unpushed"),
        review("fix2", 5, "internal-unpushed"),
      ],
      rounds: [
        { from: "fix1", made: "fix2", at: minute(4) },
        { from: "new", made: "fix1", at: minute(2) },
      ],
      patches: [patch("fix1", "new", 2), patch("fix2", "new", 4)],
      comments: [
        { kind: "review-post", head: "new", text: "of the review", at: minute(1) },
        { kind: "fix-post", head: "fix1", text: "of the fix", at: minute(2) },
        { kind: "shadow-fix-summary", head: "fix1", text: "of the second", at: minute(4) },
      ],
    });
    assert.deepEqual(stories, [
      {
        ...{ head: "new", decided: true },
        steps: ["review new", "fix fix1", "review fix1", "fix fix2", "review fix2"],
        comments: ["of the review", "of the fix", "of the second"],
      },
    ]);
  });

  it("puts the current commit first, then the newest", () => {
    const stories = said({
      decisions: [decision("old", "old", 8), decision("older", "older", 2)],
      reviews: [review("new", 1)],
    });
    assert.deepEqual(
      stories.map(({ head, decided }) => [head, decided]),
      [
        ["new", false],
        ["old", true],
        ["older", true],
      ],
    );
  });

  it("shows a fix whose round is not on record any more, and one that was too large", () => {
    const lost = said({
      reviews: [review("new", 1), review("fix1", 3, "internal-unpushed")],
      patches: [patch("fix1", "new", 2)],
    });
    assert.deepEqual(lost[0]?.steps, ["review new", "fix fix1", "review fix1"]);
    const large = said({ rounds: [{ from: "new", made: null, at: minute(2) }] });
    assert.deepEqual(large[0]?.steps, ["fix -"]);
  });

  it("tells a conflict that could not be kept on the head it was made on", () => {
    const stories = storiesOf({
      ...NONE,
      currentHead: "new",
      reviews: [review("old", 1)],
      unkept: [
        { head: "new", why: "too-large", at: minute(3) },
        { head: "old", why: "failed", at: minute(2) },
        { head: "gone", why: "failed", at: minute(4) },
      ],
    });
    assert.deepEqual(
      stories.map(({ head, unkept }) => [head, unkept.map(({ why }) => why)]),
      [
        ["new", ["too-large"]],
        ["old", ["failed"]],
      ],
    );
  });

  it("reads an unkept conflict off the terminal notice and says it", async () => {
    const at = minute(4);
    const failedAt = minute(2);
    const db = {
      query<R extends object>(sql: string): Promise<{ rows: R[]; rowCount: number }> {
        const rows = sql.includes("->>'kept'")
          ? [
              { head: "new", kept: "failed", created_at: failedAt },
              { head: "new", kept: "too-large", created_at: at },
              { head: "new", kept: "kept", created_at: minute(5) },
              { head: "elsewhere", kept: "failed", created_at: minute(1) },
            ]
          : [];
        return Promise.resolve({ rows: rows as R[], rowCount: rows.length });
      },
    };
    const stories = await readStories(db, "octo-org/widgets#7", "new");
    assert.deepEqual(
      stories.map(({ head, unkept }) => ({ head, unkept })),
      [
        {
          head: "new",
          unkept: [
            { why: "failed", at: failedAt },
            { why: "too-large", at },
          ],
        },
      ],
    );
    const entry: ShadowListEntry = {
      ...{ threadKey: "octo-org/widgets#7", repo: "octo-org/widgets", number: 7 },
      ...{ currentHead: "new", closedAt: null, decision: null, outdated: null, due: null },
    };
    const text = storyText(entry, stories, false);
    assert.match(
      text,
      /What the agent made of the conflict could not be kept, because it could not be stored\./u,
    );
    assert.match(
      text,
      /What the agent made of the conflict could not be kept, because it is too large\./u,
    );
    const encoded = JSON.stringify(storyJson(entry, stories));
    assert.ok(
      encoded.includes(
        `"unkeptConflict":[{"why":"failed","at":"${failedAt.toISOString()}"},{"why":"too-large","at":"${at.toISOString()}"}]`,
      ),
    );
  });
});
