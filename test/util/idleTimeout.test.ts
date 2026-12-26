import assert from "node:assert/strict";
import { it } from "node:test";

import { parseConfig } from "../../src/config/parse.js";
import { parseDuration } from "../../src/util/duration.js";
import { DEFAULT_IDLE_TIMEOUT_MS } from "../../src/util/idleTimeout.js";
import { minimal } from "../config/fixtures.js";

it("lets an agent be silent for 20 minutes by default, in the settings and in milliseconds", () => {
  const { idle_timeout } = parseConfig(minimal()).agents["helper"] ?? assert.fail();
  assert.equal(parseDuration(idle_timeout), 20 * 60_000);
  assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 20 * 60_000);
});
