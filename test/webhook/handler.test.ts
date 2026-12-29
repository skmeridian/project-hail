import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { deliveryOf, jobOf } from "../../src/forge/types.js";
import { MissingIssueRepositoryId } from "../../src/forge/issueLook.js";
import { createWebhookHandler, forgeIdOf } from "../../src/webhook/handler.js";
import type { DeliveryResult, HandleWebhook, WebhookDeps } from "../../src/webhook/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryProcessedEventStore } from "../fakes/processedEventStore.js";
import {
  FAKE_SIGNATURE_HEADER,
  FakeIngestStore,
  FakeWebhookSource,
  bodyOf,
  bytes,
  eventFor,
  signedRequest,
} from "./support.js";

interface Rig {
  readonly handle: HandleWebhook;
  readonly store: FakeIngestStore;
  readonly log: MemoryLogger;
  readonly sources: Map<string, FakeWebhookSource>;
  readonly source: (forgeId: string) => FakeWebhookSource;
  onDelivery: WebhookDeps["onDelivery"];
}

function rig(
  forgeIds: readonly string[] = ["github"],
  maxBodyBytes = 1024,
  serves: WebhookDeps["serves"] = () => true,
): Rig {
  const sources = new Map(forgeIds.map((id) => [id, new FakeWebhookSource(id)]));
  const store = new FakeIngestStore();
  const log = new MemoryLogger();
  const handle = createWebhookHandler({
    onDelivery: (...delivery) => made.onDelivery?.(...delivery),
    serves,
    sourceFor: (forgeId) => sources.get(forgeId),
    store,
    processedEvents: new MemoryProcessedEventStore(),
    log,
    clock: new FakeClock(),
    maxBodyBytes,
  });
  const source = (forgeId: string): FakeWebhookSource => {
    const found = sources.get(forgeId);
    assert.ok(found, `no source for ${forgeId}`);
    return found;
  };
  const made: Rig = { handle, store, log, sources, source, onDelivery: undefined };
  return made;
}

const BODY = '{"delivery":"d-1","pr":7}';

describe("createWebhookHandler", () => {
  it("accepts a verified event and records exactly the derived delivery and job", async () => {
    const { handle, store } = rig();
    const response = await handle(signedRequest("github", BODY));
    assert.equal(response.status, 202);
    assert.deepEqual(bodyOf(response), { status: "accepted" });
    const event = eventFor("github", "d-1", 7);
    assert.deepEqual(store.calls, [{ delivery: deliveryOf(event), jobs: [jobOf(event)] }]);
  });

  it("answers a repeated delivery with 200 and enqueues nothing more", async () => {
    const { handle, store } = rig();
    await handle(signedRequest("github", BODY));
    const again = await handle(signedRequest("github", BODY));
    assert.equal(again.status, 200);
    assert.deepEqual(bodyOf(again), { status: "duplicate" });
    assert.equal(store.recorded.size, 1);
  });

  it("logs a missing immutable issue repository id without exposing issue text", async () => {
    const { handle, source, log, store } = rig();
    source("github").parseThrows = new MissingIssueRepositoryId();
    const response = await handle(signedRequest("github", '{"issue":{"title":"private text"}}'));
    assert.equal(response.status, 200);
    assert.deepEqual(log.names(), ["webhook.received", "issue.repository_id.missing"]);
    assert.ok(!JSON.stringify(log.events).includes("private text"));
    assert.deepEqual(store.calls, []);
  });

  it("reports what became of each delivery to a configured forge, and nothing about other requests", async () => {
    const seen: [string, DeliveryResult][] = [];
    const r = rig(["github"], 40, (repo) => repo.slug === "octo-org/widgets" && served);
    let served = true;
    const send = (body: string, more = {}, forge = "github") =>
      r.handle(signedRequest(forge, body, more));
    r.onDelivery = (...delivery) => void seen.push(delivery);
    await send(BODY);
    await send(BODY);
    await send('{"ignore":true}');
    served = false;
    await send('{"delivery":"d-3","pr":7}');
    served = true;
    await send(BODY, { headers: {} });
    await send("not json");
    await send(BODY, { method: "GET" });
    await send(" ".repeat(41));
    r.store.failWith = new Error("down");
    await send('{"delivery":"d-4","pr":7}');
    assert.deepEqual(
      seen.map(([, result]) => result),
      [
        ...["accepted", "duplicate", "ignored", "ignored", "unverified", "malformed"],
        ...["refused", "refused", "unavailable"],
      ],
    );
    assert.deepEqual(new Set(seen.map(([forge]) => forge)), new Set(["github"]));

    seen.length = 0;
    await send(BODY, {}, "somebody-chose-this");
    await send(BODY, { method: "GET" }, "somebody-chose-this");
    await send(BODY, { path: "/other" });
    assert.deepEqual(seen, []);

    r.onDelivery = () => {
      throw new Error("invented");
    };
    assert.equal((await send(BODY, { headers: {} })).status, 401);
  });

  it("never lets unverified bytes reach parse or the store", async () => {
    const { handle, store, source } = rig();
    const unsigned = signedRequest("github", BODY, { headers: {} });
    const wrong = signedRequest("github", BODY, { headers: { [FAKE_SIGNATURE_HEADER]: "nope" } });
    for (const request of [unsigned, wrong]) {
      const response = await handle(request);
      assert.equal(response.status, 401);
      assert.deepEqual(bodyOf(response), { status: "rejected", reason: "verification_failed" });
    }
    assert.equal(source("github").verified.length, 2);
    assert.equal(source("github").parsed.length, 0);
    assert.equal(store.calls.length, 0);
  });

  it("fails closed when a source's verify throws", async () => {
    const { handle, store, source } = rig();
    source("github").verifyThrows = new Error("boom: internal detail");
    const response = await handle(signedRequest("github", BODY));
    assert.equal(response.status, 401);
    assert.equal(source("github").parsed.length, 0);
    assert.equal(store.calls.length, 0);
    assert.ok(!response.body.includes("boom"));
  });

  it("verifies and parses the very bytes it received", async () => {
    const { handle, source } = rig();
    const raw = bytes('{"delivery":"d-2",\r\n "pr":7}\r\n');
    await handle(signedRequest("github", "", { rawBody: raw }));
    assert.equal(source("github").verified[0], raw);
    assert.equal(source("github").parsed[0], raw);
  });

  it("verifies before it parses", async () => {
    const { handle, source } = rig();
    const order: string[] = [];
    const fake = source("github");
    const verify = fake.verify.bind(fake);
    const parse = fake.parse.bind(fake);
    fake.verify = (raw, headers) => {
      order.push("verify");
      return verify(raw, headers);
    };
    fake.parse = (raw) => {
      order.push("parse");
      return parse(raw);
    };
    await handle(signedRequest("github", BODY));
    assert.deepEqual(order, ["verify", "parse"]);
  });

  it("rejects a verified but malformed body with 400 and no detail", async () => {
    const { handle, store, source } = rig();
    const notJson = await handle(signedRequest("github", "not json"));
    assert.equal(notJson.status, 400);
    assert.deepEqual(bodyOf(notJson), { status: "rejected", reason: "malformed" });

    source("github").parseThrows = new TypeError("secret-looking internal detail");
    const unexpected = await handle(signedRequest("github", BODY));
    assert.equal(unexpected.status, 400);
    assert.ok(!unexpected.body.includes("internal detail"));
    assert.equal(store.calls.length, 0);
  });

  it("answers 200 and stores nothing for an event Hail does not act on", async () => {
    const { handle, store } = rig();
    const response = await handle(signedRequest("github", '{"ignore":true}'));
    assert.equal(response.status, 200);
    assert.deepEqual(bodyOf(response), { status: "ignored" });
    assert.equal(store.calls.length, 0);
  });

  it("answers 200 for a repository that is not served, with one log event and no row", async () => {
    const asked: unknown[] = [];
    const { handle, store, log } = rig(["github"], 1024, (repo) => {
      asked.push(repo);
      return false;
    });
    const forged = { ...signedRequest("github", BODY), headers: {} };
    assert.equal((await handle(forged)).status, 401);
    assert.deepEqual(asked, [], "asked only about a verified event");
    log.events.length = 0;
    const response = await handle(signedRequest("github", BODY));
    assert.equal(response.status, 200);
    assert.deepEqual(bodyOf(response), { status: "ignored" });
    assert.deepEqual(asked, [{ forgeId: "github", slug: "octo-org/widgets" }]);
    assert.deepEqual(store.calls, []);
    assert.deepEqual(
      log.events.map((entry) => entry.name),
      ["webhook.received", "repo.unconfigured.warn"],
    );
  });

  it("answers 503 when it cannot find out whether the repository is served", async () => {
    const { handle, store } = rig(["github"], 1024, () => Promise.reject(new Error("no database")));
    assert.equal((await handle(signedRequest("github", BODY))).status, 503);
    assert.deepEqual(store.calls, []);
  });

  it("rejects an oversized body with 413 before verification", async () => {
    const { handle, source } = rig(["github"], 16);
    const atLimit = await handle(signedRequest("github", "x".repeat(16)));
    assert.equal(atLimit.status, 400, "a body at the limit is verified and parsed");
    const over = await handle(signedRequest("github", "x".repeat(17)));
    assert.equal(over.status, 413);
    assert.equal(source("github").verified.length, 1);
  });

  it("routes each forge id to its own source", async () => {
    const { handle, store, source } = rig(["github", "gitlab-internal"]);
    const response = await handle(signedRequest("gitlab-internal", '{"delivery":"g-1","pr":3}'));
    assert.equal(response.status, 202);
    assert.equal(source("gitlab-internal").parsed.length, 1);
    assert.equal(source("github").verified.length, 0);
    assert.equal(store.calls[0]?.jobs[0]?.payload["forgeId"], "gitlab-internal");
  });

  it("answers 404 for an unknown forge or path and 405 for a wrong method", async () => {
    const { handle, store, source } = rig();
    const unknownForge = await handle(signedRequest("gitea", BODY));
    assert.equal(unknownForge.status, 404);
    for (const path of ["/", "/webhook", "/webhook/", "/webhook/a/b", "/webhook/..", "/hook/x"]) {
      const response = await handle(signedRequest("github", BODY, { path }));
      assert.equal(response.status, 404, path);
    }
    const get = await handle(signedRequest("github", BODY, { method: "GET" }));
    assert.equal(get.status, 405);
    assert.equal(get.headers["allow"], "POST");
    assert.equal(source("github").verified.length, 0);
    assert.equal(store.calls.length, 0);
  });

  it("answers 503 without detail when the store is unavailable", async () => {
    const { handle, store, log } = rig();
    store.failWith = new Error("connect failed to db.internal.example");
    const response = await handle(signedRequest("github", BODY));
    assert.equal(response.status, 503);
    assert.equal(response.headers["retry-after"], "30");
    assert.ok(!response.body.includes("internal"));
    const logged = JSON.stringify(log.events);
    assert.ok(!logged.includes("db.internal.example"));

    store.failWith = undefined;
    const retried = await handle(signedRequest("github", BODY));
    assert.equal(retried.status, 202, "the sender's retry is accepted, not treated as a duplicate");
  });

  it("logs webhook.received first, then one outcome", async () => {
    const { handle, log } = rig();
    await handle(signedRequest("github", BODY));
    await handle(signedRequest("github", BODY, { headers: {} }));
    assert.deepEqual(log.names(), [
      "webhook.received",
      "webhook.accepted",
      "webhook.received",
      "webhook.rejected",
    ]);
    assert.deepEqual(log.events[0]?.fields, {
      forge: "github",
      method: "POST",
      bytes: BODY.length,
    });
    assert.equal(log.events[1]?.fields["delivery"], "d-1");
  });

  it("never logs the body or the signature", async () => {
    const { handle, log } = rig();
    const request = signedRequest("github", '{"delivery":"d-9","pr":7,"note":"body-marker"}', {
      headers: { [FAKE_SIGNATURE_HEADER]: "signature-marker" },
    });
    await handle(request);
    const logged = JSON.stringify(log.events);
    assert.ok(!logged.includes("body-marker"));
    assert.ok(!logged.includes("signature-marker"));
  });

  it("answers GET /health as a liveness check without touching the store", async () => {
    const { handle, store } = rig();
    const response = await handle({
      method: "GET",
      path: "/health",
      headers: {},
      rawBody: new Uint8Array(),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(bodyOf(response), { status: "ok" });
    assert.equal(store.calls.length, 0);
  });

  it("keeps nothing between calls: two handlers over one store agree on duplicates", async () => {
    const first = rig();
    const second = createWebhookHandler({
      serves: () => true,
      sourceFor: (forgeId) => first.sources.get(forgeId),
      store: first.store,
      processedEvents: new MemoryProcessedEventStore(),
      log: first.log,
      clock: new FakeClock(),
      maxBodyBytes: 1024,
    });
    assert.equal((await first.handle(signedRequest("github", BODY))).status, 202);
    assert.equal((await second(signedRequest("github", BODY))).status, 200);
  });
});

describe("forgeIdOf", () => {
  it("extracts a forge id only from a well-formed webhook path", () => {
    assert.equal(forgeIdOf("/webhook/github"), "github");
    assert.equal(forgeIdOf("/webhook/gitlab-internal/"), "gitlab-internal");
    assert.equal(forgeIdOf("/webhook/azure.devops_2"), "azure.devops_2");
    assert.equal(forgeIdOf("/webhook/.hidden"), undefined);
    assert.equal(forgeIdOf("/webhook/a b"), undefined);
    assert.equal(forgeIdOf(`/webhook/${"a".repeat(65)}`), undefined);
    assert.equal(forgeIdOf("/api/webhook/github"), undefined);
  });
});
