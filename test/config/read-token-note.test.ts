import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

const TOKEN = { type: "token", token: "${env:HAIL_BOT_TOKEN}" };
const READING = { ...TOKEN, read_token: "${env:HAIL_READ_TOKEN}" };

/** The paths of the notes about the forge's credentials. */
const notes = (auth: object, kind = "github"): string[] => {
  const webhook = { secret: "${env:HAIL_WEBHOOK_SECRET}" };
  const check = checkConfig(minimal({ forges: { main: { kind, auth, bot_id: "4000", webhook } } }));
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  return check.notes.map(({ path }) => path).filter((path) => path.startsWith("forges."));
};

describe("what hail config check says about auth.read_token", () => {
  it("says what a worker will ask of it, or that it is accepted without a proof", () => {
    assert.deepEqual(notes(READING), ["forges.main.auth.read_token"]);
    assert.deepEqual(notes({ ...READING, accept_unproven_read_token: true }), [
      "forges.main.auth.accept_unproven_read_token",
    ]);
  });

  it("says nothing without one, or on a code host where the worker does not look at it", () => {
    assert.deepEqual(notes(TOKEN), []);
    assert.deepEqual(notes(READING, "gitlab"), []);
  });
});
