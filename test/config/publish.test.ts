import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const APP = { type: "app", app_id: 1001, private_key: "${env:HAIL_APP_KEY}" };
const PAT = { type: "token", token: "${env:HAIL_TOKEN}" };

function check(repo: Raw, auth: Raw = APP) {
  const main = {
    kind: "github",
    auth,
    bot_id: "4000",
    webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" },
  };
  const checks = { publish: { enabled: true } };
  const slug = "octo-org/widgets";
  return checkConfig(minimal({ forges: { main }, repos: { [slug]: { checks, ...repo } } }));
}
const internal = { review: { internal: "required" } };

describe("checks.publish", () => {
  it("is off unless it is asked for", () => {
    const { effective } = checkConfig(minimal());
    const { value } =
      effective["octo-org/widgets"]?.find(({ path }) => path === "checks.publish.enabled") ?? {};
    assert.equal(value, "false");
  });

  it("needs an App and a required internal review", () => {
    assert.deepEqual(check(internal).problems, []);
    const at = (found: ReturnType<typeof check>) => found.problems.map(({ message }) => message);
    assert.match(at(check(internal, PAT)).join(), /needs a GitHub App/u);
    const advisory = { review: { internal: "advisory" }, merge: { mode: "manual" } };
    assert.match(at(check(advisory)).join(), /needs review\.internal: required/u);
  });

  it("takes a second name for another merger, which needs the first check and differs from it", () => {
    const problems = (publish: Raw) =>
      check({ ...internal, checks: { publish } }).problems.map(({ message }) => message);
    assert.deepEqual(problems({ enabled: true, clear: "hail/clear" }), []);
    assert.match(problems({ clear: "hail/clear" }).join(), /needs checks\.publish\.enabled: true/u);
    const same = problems({ enabled: true, clear: "hail/review" });
    assert.match(same.join(), /must differ from checks\.publish\.review/u);
  });

  it("no longer knows a check for the gate", () => {
    const checks = { publish: { enabled: true, gate: "hail/gate" } };
    assert.notDeepEqual(check({ ...internal, checks }).problems, []);
  });
});
