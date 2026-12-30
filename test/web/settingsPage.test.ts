import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SiteFacts } from "../../src/web/wire.js";
import { settingsPage } from "../../src/web/settingsPage.js";

const now = new Date("2031-03-04T12:00:00.000Z");
const facts: SiteFacts = {
  revision: 1,
  state: "on",
  people: [],
  agents: [{ name: "codex", models: ["model-a"] }],
  max: {},
  loosen: [],
  results: [],
  settings: [
    {
      repo: null,
      path: "build.order.top",
      value: "<script>alert(1)</script>",
      source: "file",
      by: null,
      at: null,
      until: null,
      covers: false,
      beaten: false,
    },
    {
      repo: "octo-org/widgets",
      path: "build.enabled",
      value: true,
      source: "website",
      by: "12",
      at: now,
      until: null,
      covers: true,
      beaten: false,
    },
  ],
};

const OTHER = "octo-org/gadgets";

describe("website settings page", () => {
  it("shows the list for all, escaped, and only the repositories of this person", () => {
    const [first] = facts.settings;
    assert.ok(first);
    const foreign = { ...facts, settings: [...facts.settings, { ...first, repo: OTHER }] };
    const page = settingsPage(foreign, { now, repo: null, repositories: ["octo-org/widgets"] });
    assert.match(page, /&lt;script&gt;/u);
    assert.doesNotMatch(page, /<script>/u);
    assert.doesNotMatch(page, /gadgets/u);
    assert.match(page, /Changing these needs admin rights in every repository/u);
    assert.match(page, /href="\/settings\?repo=octo-org%2Fwidgets"/u);
  });

  it("shows for a repository what is its own and what it shares, with a way back to all", () => {
    const page = settingsPage(facts, {
      ...{ now, repo: "octo-org/widgets", repositories: ["octo-org/widgets"] },
    });
    assert.match(page, /<a href="\/settings">For all repositories<\/a>/u);
    assert.match(page, /The same as for all repositories/u);
    assert.match(page, /by account 12/u);
    assert.match(page, /The settings file says something else/u);
    assert.match(page, /path=build\.enabled&amp;repo=octo-org%2Fwidgets/u);
  });

  it("offers no change while the changes do not fit or are too many", () => {
    for (const [state, words] of [
      ["refused", /do not fit the settings file/u],
      ["too-large", /too many settings/u],
    ] as const) {
      const page = settingsPage({ ...facts, state }, { now, repo: null, repositories: [] });
      assert.match(page, words);
      assert.doesNotMatch(page, /settings\/change/u);
    }
  });
});
