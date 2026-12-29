import assert from "node:assert/strict";
import { it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

const warned = (checks: Record<string, unknown>, mode = "shadow"): number =>
  checkConfig(minimal({ repos: { "octo-org/widgets": { mode, checks } } })).warnings.filter(
    ({ path, message }) => path.endsWith("checks.queue_only") && message.includes("skipped_passes"),
  ).length;

it("warns that a check of the queue alone holds every pull request while a skipped one is not green", () => {
  assert.equal(warned({ queue_only: ["full"] }), 1);
  assert.equal(warned({ queue_only: ["full"], skipped_passes: true }), 0);
  assert.equal(warned({ queue_only: ["full"] }, "off"), 0);
  assert.equal(warned({}), 0);
});
