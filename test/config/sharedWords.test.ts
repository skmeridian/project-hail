import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { commands as commandWords } from "../../src/config/schema/policy.js";
import { minimal } from "./fixtures.js";

const NAMES = Object.entries(commandWords.parse({})).flatMap(([name, word]) =>
  typeof word === "string" ? [name] : [],
);
const OWN = Object.fromEntries(NAMES.map((name) => [name, `hail:${name.replace("_", "-")}`]));

describe("hail config check, beside another bot", () => {
  const warned = (patch: Record<string, unknown>, bots: readonly string[] = ["5151"]): string[] => {
    const base = minimal();
    const { main } = base["forges"] as { main: Record<string, unknown> };
    const check = checkConfig({
      ...base,
      forges: { main: { ...main, bot_login: "hail-bot[bot]", foreign_bots: bots } },
      defaults: { ...(base["defaults"] as Record<string, unknown>), ...patch },
    });
    assert.equal(check.ok, true, JSON.stringify(check.problems));
    return [...check.warnings, ...check.notes]
      .map(({ message }) => message)
      .filter((message) => /default word|no effect yet/u.test(message));
  };

  it("works also where a branch pattern gives consent", () => {
    const consent = { mode: "branch", pattern: "hail/*" };
    assert.deepEqual(warned({ consent, commands: OWN }), []);
  });

  it("names every word that is still the default", () => {
    const [message, ...more] = warned({});
    assert.deepEqual(more, []);
    for (const name of [...NAMES.map((word) => `commands.${word}`), "consent.label"]) {
      assert.match(message ?? "", new RegExp(`\\b${name}\\b`, "u"));
    }
    const consent = { mode: "label", label: "hail" };
    const [one] = warned({ consent, commands: { ...OWN, fix: "bot:fix" } });
    assert.match(one ?? "", /^has the default word for commands\.fix, and/u);
    const [off] = warned({ consent: { mode: "command", on: "hail:on" }, commands: OWN });
    assert.match(off ?? "", /^has the default word for consent\.off, and/u);
  });

  it("is a note, so --strict does not fail for a bot that knows none of the words", () => {
    const base = minimal();
    const { main } = base["forges"] as { main: Record<string, unknown> };
    const check = checkConfig({ ...base, forges: { main: { ...main, foreign_bots: ["5151"] } } });
    const about = ({ message }: { message: string }) => message.includes("default word");
    assert.deepEqual([check.warnings.some(about), check.notes.some(about)], [false, true]);
  });

  it("is silent with words of its own, also about one that has no effect yet", () => {
    assert.deepEqual(warned({ consent: { mode: "label", label: "hail" }, commands: OWN }), []);
    assert.deepEqual(warned({ consent: { mode: "reviewer" }, commands: OWN }), []);
  });

  it("is silent without another bot, where a renamed word without effect is worth a line", () => {
    assert.deepEqual(warned({}, []), []);
    assert.match(warned({ commands: { waive: "hail:waive" } }, []).join(), /has no effect yet/u);
  });
});
