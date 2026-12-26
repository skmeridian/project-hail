import assert from "node:assert/strict";
import { it } from "node:test";
import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

it("hail config check names the setting that gemini needs with a subscription, and only then", () => {
  const notes = (adapter: string, mode: string): string[] => {
    const check = checkConfig(
      minimal({ agents: { helper: { type: "cli", adapter, auth: { mode } } } }),
    );
    assert.equal(check.ok, true, JSON.stringify(check.problems));
    return check.notes.filter(({ path }) => path.startsWith("agents.")).map((note) => note.message);
  };
  const [note, ...more] = notes("gemini", "subscription");
  assert.match(note ?? "", /security\.folderTrust\.enabled is false/u);
  assert.deepEqual(more, []);
  assert.deepEqual(notes("gemini", "api-key"), []);
  assert.deepEqual(notes("codex", "subscription"), []);
});
