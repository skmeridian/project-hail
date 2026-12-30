import assert from "node:assert/strict";
import { it } from "node:test";

import type { ChangeEntry } from "../../src/web/changeMessage.js";
import { changePage } from "../../src/web/changePage.js";
import type { SiteFacts } from "../../src/web/wire.js";

const now = new Date("2031-03-04T12:00:00.000Z");
const pageFor = (
  before: unknown,
  entry: Partial<ChangeEntry> & Pick<ChangeEntry, "path">,
  more: Partial<SiteFacts> = {},
): string =>
  changePage(
    {
      ...{ revision: 1, state: "on", people: [], agents: [], max: {}, loosen: [], results: [] },
      settings: [
        {
          ...{ repo: null, path: entry.path, value: before, source: "file", by: null },
          ...{ at: null, until: null, covers: false, beaten: false },
        },
      ],
      ...more,
    },
    { draftText: "a-draft", now, entry: { repo: null, until: null, ...entry } },
  );
const LOOSER = /does not allow this here/u;
const DEARER = /can only be lowered here/u;

it("warns of what Hail turns down, and of nothing else", () => {
  const cases: readonly (readonly [string, unknown, unknown, RegExp | null])[] = [
    ["build.enabled", false, true, LOOSER],
    ["build.enabled", true, false, null],
    ["build.plan_approval.mode", "always", "never", LOOSER],
    ["build.plan_approval.mode", "never", "always", null],
    ["build.oversized", "propose", "split", LOOSER],
    ["build.oversized", "split", "ask", null],
    ["build.plan_approval.labels", ["a", "b"], ["a"], LOOSER],
    ["build.plan_approval.labels", ["a"], ["a", "b"], null],
    ["build.attempts", 2, 3, DEARER],
    ["build.attempts", 3, 2, null],
    ["limits.max_elapsed.max", "90m", "2h", DEARER],
    ["limits.max_elapsed.max", "2h", "90m", null],
  ];
  for (const [path, before, value, warning] of cases) {
    const page = pageFor(before, { path, value });
    if (warning === null) assert.doesNotMatch(page, /turn (?:it|this) down/u, path);
    else assert.match(page, warning, path);
    // It only warns: Hail decides.
    assert.match(page, /action="\/settings\/confirm"/u);
    assert.match(page, /name="draft" value="a-draft"/u);
  }
  const build = { path: "build.enabled", value: true };
  assert.doesNotMatch(pageFor(false, build, { loosen: ["build.enabled"] }), LOOSER);
  const tries = { path: "build.attempts", value: 3 };
  assert.doesNotMatch(pageFor(2, tries, { max: { "build.attempts": 4 } }), DEARER);
});

it("sends nothing when nothing would change", () => {
  const same = { path: "build.attempts", value: 2 };
  assert.match(pageFor(2, same), /Nothing would change/u);
  assert.doesNotMatch(pageFor(2, same), /<form/u);
  // Only for a while, or only for one repository, is a change.
  assert.match(pageFor(2, { ...same, until: "2031-03-05T12:00:00.000Z" }), /ends .*in 1 d/su);
  assert.match(pageFor(2, { ...same, repo: "octo-org/widgets" }), /for octo-org\/widgets.*<form/su);
  assert.match(pageFor(2, { path: same.path, remove: true }), /what the settings file says/u);
});

it("escapes what comes from outside", () => {
  const page = pageFor("P0", { path: "build.order.top", value: `"><script>alert(1)</script>` });
  assert.doesNotMatch(page, /<script/u);
  assert.match(page, /&lt;script&gt;/u);
});
