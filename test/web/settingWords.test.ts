import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SITE_SETTINGS } from "../../src/util/siteSettingList.js";
import { SETTING_WORDS, valueWords } from "../../src/web/settingWords.js";

describe("the words of the settings", () => {
  const known = (path: string) => SITE_SETTINGS.find((one) => one.path === path) ?? assert.fail();

  it("exist for every setting and for no other, each name once in its group", () => {
    assert.deepEqual(
      Object.keys(SETTING_WORDS).sort(),
      SITE_SETTINGS.map(({ path }) => path).sort(),
    );
    const names = Object.values(SETTING_WORDS).map(({ group, name }) => `${group}: ${name}`);
    assert.equal(new Set(names).size, names.length);
  });

  it("never show a value that does not fit as it is", () => {
    for (const setting of SITE_SETTINGS)
      for (const value of [{ hostile: "x" }, [{ agent: 1 }], [1]])
        assert.equal(valueWords(setting, value), "a value this page cannot show");
  });

  it("tell each kind of value in plain words", () => {
    const cases: readonly (readonly [string, unknown, string])[] = [
      ["build.enabled", true, "on"],
      ["build.plan_approval.mode", "labels", "for issues with certain labels"],
      ["build.oversized", "propose", "only post a proposal"],
      ["roles.fix.agents", ["codex", "helper"], "codex, then helper"],
      ["roles.fix.model", null, "the AI's own choice"],
      ["build.order.priorities", [], "none"],
      ["build.order.top", null, "not set"],
      [
        "roles.fix.failover",
        [{ agent: "codex", model: "model-b", effort: "high" }, "helper"],
        "codex with model-b, high effort; helper",
      ],
    ];
    for (const [path, value, words] of cases)
      assert.equal(valueWords(known(path), value), words, path);
  });
});
