import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SITE_SETTINGS, siteSetting } from "../../src/util/siteSettingList.js";
import type { SiteSetting } from "../../src/util/siteSettingList.js";
import { readForm, settingForm } from "../../src/web/settingForm.js";
import type { SiteFacts } from "../../src/web/wire.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const WIDGETS = "octo-org/widgets";

const fact = (path: string, value: unknown, more: Partial<SiteFacts["settings"][number]> = {}) => ({
  ...{ repo: null, path, value, source: "file" as const, by: null, at: null, until: null },
  ...{ covers: false, beaten: false },
  ...more,
});
const factsWith = (...settings: SiteFacts["settings"]): SiteFacts => ({
  ...{ revision: 1, state: "on", people: [], loosen: [], results: [], settings },
  agents: [
    { name: "alpha", models: ["model-a", "model-b"] },
    { name: "beta", models: ["model-c"] },
  ],
  max: { "build.attempts": 4 },
});
const known = (path: string): SiteSetting => siteSetting(path) ?? assert.fail(path);

const ENTITIES = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
const plain = (text = ""): string =>
  Object.entries(ENTITIES).reduce((all, [entity, sign]) => all.replaceAll(entity, sign), text);
const attribute = (tag: string, name: string): string =>
  plain(new RegExp(`\\b${name}="([^"]*)"`, "u").exec(tag)?.[1]);

/** What a browser sends when a person presses the button of a form and changes nothing. */
function sent(page: string, button = ""): URLSearchParams {
  const forms = [...page.matchAll(/<form\b[^>]*>([^]*?)<\/form>/gu)].map(([, inner = ""]) => inner);
  const form = forms.find((inner) => inner.includes(button === "" ? "Show what" : button));
  assert.ok(form !== undefined);
  const fields = new URLSearchParams();
  for (const [tag, , , body = ""] of form.matchAll(
    /<(input)\b[^>]*>|<(select|textarea)\b[^>]*>([^]*?)<\/\2>/gu,
  )) {
    const name = attribute(tag, "name");
    if (tag.startsWith("<input")) fields.append(name, attribute(tag, "value"));
    else if (tag.startsWith("<textarea")) fields.append(name, plain(body.replace(/^\n/u, "")));
    else {
      const options = [...body.matchAll(/<option\b[^>]*>/gu)].map(([option]) => option);
      const chosen = options.find((option) => /\bselected\b/u.test(option)) ?? options[0] ?? "";
      fields.append(name, attribute(chosen, "value"));
    }
  }
  if (button !== "") fields.append("remove", "1");
  return fields;
}

const VALUES: Readonly<Record<SiteSetting["kind"], readonly unknown[]>> = {
  agents: [["alpha"], ["beta", "alpha"], ["alpha", "gone", "b", "c", "d", "e", "f"]],
  model: ["model-a", "a-model-of-the-file"],
  effort: ["low", "max"],
  backups: [
    ["beta"],
    [{ agent: "alpha", model: "model-b" }, "beta"],
    [{ agent: "beta", effort: "high" }, { agent: "gone", model: "old" }, "alpha", "beta"],
    [],
  ],
  count: [0, 3],
  duration: ["12h", "90m"],
  choice: [],
  switch: [true, false],
  label: ["P0", `"><script>alert('&amp;')</script>`],
  labels: [["P0", "a label"], ["<b>", "&lt;"], []],
};

describe("the form of a setting", () => {
  it("sends the present value when nobody changes anything, for every setting", () => {
    for (const setting of SITE_SETTINGS) {
      const values = setting.kind === "choice" ? (setting.options ?? []) : VALUES[setting.kind];
      assert.ok(values.length > 0, setting.path);
      for (const value of values) {
        const role = setting.path.split(".")[1] ?? "";
        const seats = fact(`roles.${role}.agents`, ["alpha"]);
        const facts = factsWith(fact(setting.path, value), seats);
        const page = settingForm(facts, { setting, repo: null });
        assert.ok(!page.includes("<script"));
        assert.deepEqual(readForm(sent(page), facts, NOW), {
          ok: true,
          entry: { repo: null, path: setting.path, value, until: null },
        });
      }
    }
  });

  it("offers a way back only where the website itself has set the value", () => {
    const setting = known("build.attempts");
    const forAll = fact(setting.path, 2, { source: "website", by: "101", at: NOW });
    const facts = factsWith(forAll);
    const page = settingForm(facts, { setting, repo: null });
    assert.deepEqual(readForm(sent(page, "Back to"), facts, NOW), {
      ok: true,
      entry: { repo: null, path: setting.path, remove: true, until: null },
    });
    // The repository only follows the one for all.
    assert.doesNotMatch(settingForm(facts, { setting, repo: WIDGETS }), /Back to the settings/u);
    const forged = new URLSearchParams({ path: setting.path, repo: WIDGETS, remove: "1" });
    assert.equal(readForm(forged, facts, NOW).ok, false);
  });

  it("turns how long into an end", () => {
    const facts = factsWith(fact("build.attempts", 2));
    const page = settingForm(facts, { setting: known("build.attempts"), repo: WIDGETS });
    const fields = sent(page);
    fields.set("until", "3d");
    const read = readForm(fields, facts, NOW);
    assert.ok(read.ok);
    assert.deepEqual([read.entry.repo, read.entry.until], [WIDGETS, "2031-03-07T12:00:00.000Z"]);
  });

  it("takes only its own fields, each once, and from a list only what stands on it", () => {
    const facts = factsWith(
      fact("build.attempts", 2),
      fact("roles.fix.agents", ["alpha"]),
      fact("roles.fix.model", null),
      fact("roles.fix.failover", []),
      fact("build.order.priorities", []),
      fact("limits.max_elapsed.max", "12h"),
    );
    const cases: readonly (readonly [string, Readonly<Record<string, string>>, RegExp])[] = [
      ["build.attempts", { value: "5" }, /at most 4/u],
      ["build.attempts", { value: "-1" }, /whole number/u],
      ["build.attempts", { value: "1e3" }, /whole number/u],
      ["build.attempts", { until: "9d" }, /not complete/u],
      ["build.attempts", { extra: "1" }, /not complete/u],
      ["build.attempts", { __proto__x: "1" }, /not complete/u],
      ["build.attempts", { repo: "x y" }, /not complete/u],
      ["build.attempts", { path: "merge.mode" }, /not complete/u],
      ["build.attempts", { path: "__proto__" }, /not complete/u],
      ["roles.fix.agents", { "agent-1": "alpha" }, /only once/u],
      ["roles.fix.agents", { "agent-0": "" }, /does not exist/u],
      ["roles.fix.agents", { "agent-0": "nobody-knows" }, /does not exist/u],
      ["roles.fix.model", {}, /something other/u],
      // The model of an AI that this work does not use.
      ["roles.fix.model", { value: "model-c" }, /does not exist/u],
      ["roles.fix.failover", { "seat-0": "beta model-a" }, /does not exist/u],
      ["roles.fix.failover", { "effort-0": "high" }, /Choose the AI/u],
      ["roles.fix.failover", { "seat-0": "beta", "seat-1": "beta" }, /only once/u],
      ["limits.max_elapsed.max", { value: "soon" }, /for example 12h/u],
      ["build.order.priorities", { value: "x\n".repeat(21) }, /At most 20/u],
      ["build.order.priorities", { value: "x".repeat(201) }, /too long/u],
    ];
    for (const [path, changed, why] of cases) {
      const fields = sent(settingForm(facts, { setting: known(path), repo: null }));
      for (const [name, value] of Object.entries(changed)) fields.set(name, value);
      const read = readForm(fields, facts, NOW);
      assert.ok(!read.ok, JSON.stringify([path, changed]));
      assert.match(read.sentence, why);
    }
    const twice = sent(settingForm(facts, { setting: known("build.attempts"), repo: null }));
    twice.append("value", "1");
    assert.equal(readForm(twice, facts, NOW).ok, false);
    assert.equal(readForm(new URLSearchParams(), facts, NOW).ok, false);
  });
});
