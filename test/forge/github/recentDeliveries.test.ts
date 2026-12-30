import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { setup } from "./hostSetup.js";
import { StubTransport } from "./stubTransport.js";

describe("GitHub App hook deliveries", () => {
  it("reads three cursor pages using the App transport and keeps the named fields", async () => {
    const app = new StubTransport();
    const delivery = (id: number, guid: string) => ({
      id,
      guid,
      delivered_at: "2026-12-29T12:00:00Z",
      redelivery: false,
      duration: 0.25,
      status: "OK",
      status_code: 202,
      event: "pull_request",
      action: "opened",
    });
    app.on("GET", "/app/hook/deliveries?per_page=100", {
      json: [delivery(1, "g1")],
      headers: {
        link: `<${"https://api.forge.example/app/hook/deliveries?cursor=two&per_page=100"}>; rel="next"`,
      },
    });
    app.on("GET", "/app/hook/deliveries?cursor=two&per_page=100", {
      json: [delivery(2, "g2")],
      headers: {
        link: `<${"https://api.forge.example/app/hook/deliveries?cursor=three&per_page=100"}>; rel="next"`,
      },
    });
    app.on("GET", "/app/hook/deliveries?cursor=three&per_page=100", {
      json: [delivery(3, "g3")],
    });
    const { host } = setup("app", { appTransport: app, readTransport: new StubTransport() });

    const found = await host.webhooks.recentDeliveries?.();
    assert.deepEqual(
      found?.map((row) => row.guid),
      ["g1", "g2", "g3"],
    );
    assert.equal(app.calls.length, 3);
  });

  it("is not available without the App transport", () => {
    const { host } = setup();
    assert.equal(typeof host.webhooks.recentDeliveries, "undefined");
  });
});
