import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createMetricsHandler } from "../../src/observability/metricsHandler.js";
import { listenMetrics } from "../../src/observability/metricsServer.js";
import { testRegistry } from "./support.js";

const HERE = { host: "127.0.0.1", port: 0 };

describe("listenMetrics", () => {
  it("serves the handler over HTTP and nothing else", async () => {
    const { registry } = testRegistry();
    registry.inc("hail_plain_total");
    const server = await listenMetrics(createMetricsHandler({ reader: registry }), HERE);
    const at = `http://127.0.0.1:${String(server.port)}`;
    try {
      const page = await fetch(`${at}/metrics?from=test`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-type") ?? "", /^text\/plain; version=0\.0\.4/u);
      assert.match(await page.text(), /^hail_plain_total 1$/mu);
      const head = await fetch(`${at}/metrics`, { method: "HEAD" });
      assert.deepEqual([head.status, await head.text()], [200, ""]);
      const post = await fetch(`${at}/metrics`, { method: "POST", body: "ignored" });
      assert.equal(post.status, 405);
      assert.equal((await fetch(`${at}/webhook/main`)).status, 404);
    } finally {
      await server.close();
    }
    await assert.rejects(fetch(`${at}/metrics`));
  });

  it("rejects when the port is taken", async () => {
    const handler = createMetricsHandler({ reader: testRegistry().registry });
    const server = await listenMetrics(handler, HERE);
    try {
      await assert.rejects(listenMetrics(handler, { ...HERE, port: server.port }), {
        code: "EADDRINUSE",
      });
    } finally {
      await server.close();
    }
  });

  it("answers 500 without a reason when the handler fails", async () => {
    const server = await listenMetrics(() => Promise.reject(new Error("invented detail")), HERE);
    try {
      const page = await fetch(`http://127.0.0.1:${String(server.port)}/metrics`);
      assert.deepEqual([page.status, await page.text()], [500, ""]);
    } finally {
      await server.close();
    }
  });
});
