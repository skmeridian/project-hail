import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createMetricsHandler } from "../../src/observability/metricsHandler.js";
import { MemoryLogger } from "../fakes/logger.js";
import { testRegistry } from "./support.js";

describe("createMetricsHandler", () => {
  it("serves the exposition format on GET /metrics", async () => {
    const { registry } = testRegistry();
    registry.inc("hail_plain_total");
    const response = await createMetricsHandler({ reader: registry })({
      method: "GET",
      path: "/metrics",
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers["content-type"], "text/plain; version=0.0.4; charset=utf-8");
    assert.match(response.body, /^hail_plain_total 1$/mu);
  });

  it("answers HEAD without a body", async () => {
    const { registry } = testRegistry();
    const response = await createMetricsHandler({ reader: registry })({
      method: "head",
      path: "/metrics",
    });
    assert.equal(response.status, 200);
    assert.equal(response.body, "");
  });

  it("refuses other paths and methods", async () => {
    const { registry } = testRegistry();
    const handler = createMetricsHandler({ reader: registry, path: "/internal/metrics" });
    assert.equal((await handler({ method: "GET", path: "/metrics" })).status, 404);
    const post = await handler({ method: "POST", path: "/internal/metrics" });
    assert.equal(post.status, 405);
    assert.equal(post.headers["allow"], "GET, HEAD");
  });

  it("runs the refresh hook before collecting", async () => {
    const { registry } = testRegistry();
    const handler = createMetricsHandler({
      reader: registry,
      refresh: () => {
        registry.replace("hail_depth", [{ labels: { kind: "push" }, value: 7 }]);
        return Promise.resolve();
      },
    });
    const response = await handler({ method: "GET", path: "/metrics" });
    assert.match(response.body, /^hail_depth\{kind="push"\} 7$/mu);
  });

  it("still answers, and logs only the error type, when the refresh hook fails", async () => {
    const { registry } = testRegistry();
    registry.inc("hail_plain_total");
    const log = new MemoryLogger();
    const handler = createMetricsHandler({
      reader: registry,
      log,
      refresh: () => Promise.reject(new TypeError("connection string with a password")),
    });
    const response = await handler({ method: "GET", path: "/metrics" });
    assert.equal(response.status, 200);
    assert.match(response.body, /^hail_plain_total 1$/mu);
    assert.deepEqual(log.events, [
      { name: "metrics.refresh.failed", fields: { error_type: "TypeError" } },
    ]);
  });

  it("answers 500 without detail when collecting fails", async () => {
    const log = new MemoryLogger();
    const handler = createMetricsHandler({
      log,
      reader: {
        collect: () => {
          throw new Error("internal detail");
        },
      },
    });
    const response = await handler({ method: "GET", path: "/metrics" });
    assert.equal(response.status, 500);
    assert.equal(response.body, "metrics unavailable\n");
    assert.deepEqual(log.names(), ["metrics.scrape.failed"]);
  });
});
