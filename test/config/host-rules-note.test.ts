import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

const GITLAB = {
  kind: "gitlab",
  auth: { type: "token", token: "${env:HAIL_GITLAB_TOKEN}" },
  bot_id: "4000",
  webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" },
};

function notes(forge: Record<string, unknown> | null, mode = "shadow"): string[] {
  const base = minimal({ repos: { "octo-org/widgets": { mode } } });
  const forges = base["forges"] as Record<string, unknown>;
  const [id = ""] = Object.keys(forges);
  const found = checkConfig(forge === null ? base : { ...base, forges: { [id]: forge } });
  assert.equal(found.ok, true, JSON.stringify(found.problems));
  assert.ok(found.warnings.every(({ message }) => !message.includes("target branch")));
  return found.notes.map(({ message }) => message).filter((text) => text.includes("target branch"));
}

describe("hail config check, on a code host whose rules Hail cannot read", () => {
  it("notes that approvals and checks required there are not looked at", () => {
    const [note = "", ...others] = notes(GITLAB);
    assert.deepEqual(others, []);
    assert.match(note, /is on gitlab.*approvals.*not looked at.*checks\.required/u);
  });

  it("says nothing on Gitea, where a protected branch refuses instead", () => {
    assert.deepEqual(notes({ ...GITLAB, kind: "gitea" }), []);
  });

  it("says nothing on GitHub or for a repository that is off", () => {
    assert.deepEqual(notes(null), []);
    assert.deepEqual(notes(GITLAB, "off"), []);
  });
});
