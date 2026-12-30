import assert from "node:assert/strict";
import { request } from "node:http";
import { after, before, describe, it } from "node:test";

import { createLocalSiteServer } from "../../src/web/localServer.js";
import { SETTING_MAX_BYTES } from "../../src/web/settingRoutes.js";
import type { SiteRequest } from "../../src/web/site.js";
import { FakeClock } from "../fakes/clock.js";

describe("the server in front of the site", () => {
  const seen: SiteRequest[] = [];
  const events: string[] = [];
  const server = createLocalSiteServer({
    origin: "http://localhost:8081",
    log: (event) => events.push(event),
    clock: new FakeClock(),
    takesForms: true,
    handle: (asked) => {
      seen.push(asked);
      if (asked.path === "/broken") return Promise.reject(new Error("private detail"));
      return Promise.resolve({ status: 200, headers: { "set-cookie": ["a=1", "b=2"] }, body: "ü" });
    },
  });
  let port = 0;
  before(async () => {
    port = await server.listen({ host: "127.0.0.1", port: 0 });
  });
  after(() => server.close(1000));

  const ask = (
    path: string,
    headers: Record<string, string> = {},
    method = "GET",
    body = "",
    at = port,
  ) =>
    new Promise<{ status: number; body: string; cookies: unknown }>((resolve, reject) => {
      const sent = request(
        {
          host: "127.0.0.1",
          port: at,
          path,
          method,
          headers: { host: "localhost:8081", ...headers },
        },
        (answer) => {
          let text = "";
          answer.setEncoding("utf8").on("data", (part: string) => (text += part));
          answer.once("end", () => {
            const { statusCode: status = 0, headers: got } = answer;
            resolve({ status, body: text, cookies: got["set-cookie"] });
          });
        },
      );
      sent.once("error", reject);
      sent.end(body);
    });

  it("gives the address and the headers to the handler", async () => {
    const answer = await ask("/?repo=octo-org/widgets", { cookie: "c=3" });
    assert.deepEqual(answer, { status: 200, body: "ü", cookies: ["a=1", "b=2"] });
    const { path, headers } = seen.at(-1) as SiteRequest;
    assert.deepEqual([path, headers["query"]], ["/", "repo=octo-org/widgets"]);
    assert.equal(headers["cookie"], "c=3");
    await ask("/", { query: "repo=from-a-header" });
    assert.equal(seen.at(-1)?.headers["query"], "");
    assert.equal((await ask("/", {}, "HEAD")).body, "");
  });

  it("answers for no other host and takes no body but that of a form", async () => {
    const before = seen.length;
    const large = "x".repeat(SETTING_MAX_BYTES + 1);
    assert.equal((await ask("/settings", { "content-length": "3" }, "GET", "a=b")).status, 413);
    assert.equal((await ask("/settings/preview", {}, "POST", large)).status, 413);
    const chunked = { "transfer-encoding": "chunked" };
    assert.equal((await ask("/settings/preview", chunked, "POST", "a=b")).status, 413);
    const foreign = { host: "foreign.example" };
    assert.equal((await ask("/settings/preview", foreign, "POST", "a=b")).status, 421);
    assert.equal((await ask("/", { host: "foreign.example" })).status, 421);
    assert.equal((await ask("/", { host: "localhost:80" })).status, 421);
    assert.equal(seen.length, before);
    assert.equal((await ask("/settings/preview", {}, "POST", "a=ü")).status, 200);
    assert.equal(Buffer.from(seen.at(-1)?.body ?? []).toString(), "a=ü");
    assert.equal((await ask("/sign-out", { "content-length": "0" }, "POST")).status, 200);
  });

  it("takes no body at all while nobody can change anything", async () => {
    const closed = createLocalSiteServer({
      ...{ origin: "http://localhost:8081", log: () => undefined, clock: new FakeClock() },
      ...{ takesForms: false, handle: () => assert.fail("asked") },
    });
    const at = await closed.listen({ host: "127.0.0.1", port: 0 });
    try {
      assert.equal((await ask("/settings/preview", {}, "POST", "a=b", at)).status, 413);
    } finally {
      await closed.close(1000);
    }
  });

  it("says nothing about a failure", async () => {
    assert.deepEqual(await ask("/broken"), { status: 500, body: "", cookies: undefined });
    assert.ok(events.includes("site.request.failed"));
  });
});
