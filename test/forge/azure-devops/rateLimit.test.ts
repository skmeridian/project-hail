import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyError } from "../../../src/core/types.js";
import {
  hostErrorFromResponse,
  rateBudgetFromHeaders,
} from "../../../src/forge/azure-devops/rateLimit.js";
import { rateLimitResetAt } from "../../../src/forge/azure-devops/rateLimit.js";
import { RateLimited } from "../../../src/forge/types.js";

const NOW = new Date("2026-03-01T12:00:00Z");
const epoch = (date: string): string => String(Date.parse(date) / 1000);

describe("azure devops error and rate-limit mapping", () => {
  it("maps statuses to error kinds", () => {
    const kind = (status: number) => hostErrorFromResponse(status, {}, NOW).kind;
    assert.equal(kind(401), "forbidden");
    assert.equal(kind(403), "forbidden");
    assert.equal(kind(404), "not_found");
    assert.equal(kind(409), "conflict");
    assert.equal(kind(412), "conflict");
    assert.equal(kind(400), "validation");
    assert.equal(kind(500), "transient");
    assert.equal(kind(503), "transient");
    assert.equal(classifyError(hostErrorFromResponse(503, {}, NOW)).retryClass, "transient");
    assert.equal(classifyError(hostErrorFromResponse(400, {}, NOW)).retryClass, "fatal");
  });

  it("turns 429 into a rate limit that waits for the later of the two documented hints", () => {
    const err = hostErrorFromResponse(
      429,
      { "retry-after": "30", "x-ratelimit-reset": epoch("2026-03-01T12:02:00Z") },
      NOW,
    );
    assert.ok(err instanceof RateLimited);
    assert.equal(err.resetAt.toISOString(), "2026-03-01T12:02:00.000Z");
    assert.equal(classifyError(err).retryClass, "rate-limited");
    assert.equal(
      rateLimitResetAt({ "retry-after": "30" }, NOW).toISOString(),
      "2026-03-01T12:00:30.000Z",
    );
  });

  it("still names a future time when a blocked response carries no usable hint", () => {
    for (const headers of [
      {},
      { "retry-after": "soon" },
      { "x-ratelimit-reset": epoch("2026-03-01T11:00:00Z") },
    ]) {
      assert.ok(rateLimitResetAt(headers, NOW).getTime() > NOW.getTime());
    }
  });

  it("reads the budget headers and returns null without them", () => {
    assert.equal(rateBudgetFromHeaders({}, NOW), null);
    assert.equal(rateBudgetFromHeaders({ "x-ratelimit-remaining": "5" }, NOW), null);
    assert.deepEqual(
      rateBudgetFromHeaders(
        {
          "x-ratelimit-resource": "core",
          "x-ratelimit-limit": "200",
          "x-ratelimit-remaining": "150",
          "x-ratelimit-reset": epoch("2026-03-01T12:05:00Z"),
        },
        NOW,
      ),
      { bucket: "core", remaining: 150, limit: 200, resetAt: new Date("2026-03-01T12:05:00Z") },
    );
  });
});
