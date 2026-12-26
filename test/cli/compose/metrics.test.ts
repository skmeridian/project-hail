import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  FINAL_FLUSH_MS,
  composeMetrics,
  repositoriesByMode,
} from "../../../src/cli/compose/metrics.js";
import type { MetricsInput } from "../../../src/cli/compose/metrics.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { FetchFn, FetchResponse } from "../../../src/forge/transport.js";
import type { MetricsHandler } from "../../../src/observability/metricsHandler.js";
import type { MetricsAddress } from "../../../src/observability/metricsServer.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";

const SECRET = "invented-telemetry-value";
const OTLP = {
  exporter: "otlp",
  endpoint: "https://collector.example.test:4318",
  headers: { "x-api-key": "${secret:telemetry}", "x-team": "widgets" },
};
const configOf = (metrics: Raw) =>
  parseConfig(
    minimal({
      secrets: { telemetry: "env:HAIL_TELEMETRY_TOKEN" },
      routing: { instance_id: "hail-test" },
      repos: {
        "octo-org/widgets": { mode: "shadow" },
        "octo-org/gadgets": { mode: "shadow" },
        "octo-org/old": { mode: "off" },
      },
      observability: { metrics },
    }),
  );

const answer = (status: number): FetchResponse => ({
  status,
  headers: { forEach: () => undefined },
  text: () => Promise.resolve("{}"),
});

type Init = Parameters<FetchFn>[1];

/** Lets every step that waits for nothing but promises run. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await setImmediate();
};

function setup(metrics: Raw, over: Partial<MetricsInput> = {}) {
  const clock = new FakeClock();
  const log = new MemoryLogger();
  const sent: { url: string; init: Init }[] = [];
  const reply = { now: (): Promise<FetchResponse> => Promise.resolve(answer(200)) };
  const opened: { handler: MetricsHandler; address: MetricsAddress }[] = [];
  const reporting = composeMetrics({
    config: configOf(metrics),
    command: "worker",
    staysUp: true,
    secrets: {
      read: (value) => Promise.resolve(value === "${secret:telemetry}" ? SECRET : String(value)),
    },
    fetch: (url, init) => {
      sent.push({ url, init });
      return reply.now();
    },
    clock,
    log,
    listen: (handler, address) => {
      opened.push({ handler, address });
      return Promise.resolve({ port: address.port, close: () => Promise.resolve() });
    },
    ...over,
  });
  const db = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
  return { reporting, clock, log, sent, reply, opened, db };
}

describe("repositoriesByMode", () => {
  it("counts the served repositories, and says zero where there is none", () => {
    assert.deepEqual(repositoriesByMode(configOf({ exporter: "none" })), { live: 0, shadow: 2 });
  });
});

describe("metrics over OTLP", () => {
  it("pushes at the start, at the interval and at the end, and says that it is shadow", async () => {
    const { reporting, clock, sent, db, log } = setup(OTLP);
    reporting.start(db);
    await settle();
    assert.equal(sent.length, 1);
    reporting.metrics.inc("hail_gate_blocks_total", { reason: "checks" });
    clock.advance(60_000);
    await settle();
    assert.equal(sent.length, 2);
    await reporting.close();
    assert.equal(sent.length, 3);
    clock.advance(600_000);
    await settle();
    assert.equal(sent.length, 3, "nothing is sent after the end");
    assert.equal(clock.pendingTimers, 0);

    const { url, init } = sent[1] ?? assert.fail("no second push");
    assert.equal(url, "https://collector.example.test:4318/v1/metrics");
    assert.equal(init.redirect, "manual", "a redirect would take the headers elsewhere");
    assert.equal(init.headers["x-api-key"], SECRET);
    assert.equal(init.headers["x-team"], "widgets");
    const body = init.body ?? "";
    assert.match(body, /"hail\.write_mode","value":\{"stringValue":"shadow"\}/u);
    assert.match(body, /"hail\.command","value":\{"stringValue":"worker"\}/u);
    assert.match(body, /"hail_repositories"/u);
    assert.match(body, /"hail_gate_blocks_total"/u);
    assert.doesNotMatch(body, /octo-org|widgets/u);
    assert.deepEqual(log.events, []);
  });

  it("sends once from a process that ends by itself", async () => {
    const { reporting, sent, db } = setup(OTLP, { staysUp: false });
    reporting.start(db);
    await settle();
    assert.equal(sent.length, 0);
    await reporting.close();
    assert.equal(sent.length, 1);
  });

  it("logs a receiver that is down once, and once that it is back", async () => {
    const { reporting, clock, sent, reply, db, log } = setup(OTLP);
    reply.now = () => Promise.resolve(answer(401));
    reporting.start(db);
    await settle();
    for (let round = 0; round < 4; round += 1) {
      clock.advance(60_000);
      await settle();
    }
    assert.equal(sent.length, 5);
    reply.now = () => Promise.resolve(answer(200));
    clock.advance(60_000);
    await settle();
    await reporting.close();
    assert.deepEqual(log.events, [
      { name: "otlp.export.failed", fields: { signal: "metrics", status: 401, attempts: 1 } },
      { name: "otlp.export.recovered", fields: { signal: "metrics", failures: 5 } },
    ]);
  });

  it("does not wait for a receiver that never answers longer than the limit", async () => {
    const { reporting, clock, sent, reply, db, log } = setup(OTLP, { staysUp: false });
    reply.now = () =>
      new Promise((_, reject) => {
        sent.at(-1)?.init.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    reporting.start(db);
    let done = false;
    const closing = reporting.close().then(() => {
      done = true;
    });
    await settle();
    clock.advance(FINAL_FLUSH_MS - 1);
    await settle();
    assert.equal(done, false);
    clock.advance(1);
    await closing;
    assert.equal(sent[0]?.init.signal?.aborted, true, "the request cannot hold the process open");
    await settle();
    assert.equal(sent.length, 1, "and is not tried again");
    const logged = JSON.stringify(log.events);
    assert.ok(!logged.includes(SECRET) && !logged.includes("collector.example.test"), logged);
  });

  it("goes on without a credential that cannot be read, says so once, and takes it when it can", async () => {
    const vault = { open: false };
    const { reporting, clock, sent, db, log } = setup(OTLP, {
      secrets: {
        read: () =>
          vault.open ? Promise.resolve(SECRET) : Promise.reject(new Error(`no ${SECRET}`)),
      },
    });
    reporting.start(db);
    await settle();
    clock.advance(60_000);
    await settle();
    assert.equal(sent.length, 0);
    assert.deepEqual(log.events, [
      {
        name: "metrics.credential.failed",
        fields: { setting: "observability.metrics.headers.x-api-key" },
      },
    ]);
    vault.open = true;
    clock.advance(60_000);
    await settle();
    assert.equal(sent.length, 1);
    await reporting.close();
  });

  it("sends the last known numbers while the database cannot be read, and says so once", async () => {
    const { reporting, clock, sent, log } = setup(OTLP);
    reporting.start({ query: () => Promise.reject(new Error("connection refused")) });
    await settle();
    clock.advance(60_000);
    await settle();
    await reporting.close();
    assert.equal(sent.length, 3);
    assert.deepEqual(log.names(), ["metrics.snapshot.failed"]);
  });
});

describe("metrics for a scrape", () => {
  const scrape = (handler: MetricsHandler | undefined) =>
    (handler ?? assert.fail("no endpoint"))({ method: "GET", path: "/metrics" });

  it("listens on this machine only unless told otherwise, on the configured or the given port", async () => {
    const usual = setup({ exporter: "prometheus" });
    usual.reporting.start(usual.db);
    const other = setup({ exporter: "prometheus", host: "0.0.0.0" }, { port: 9465 });
    other.reporting.start(other.db);
    await settle();
    assert.deepEqual(usual.opened[0]?.address, { host: "127.0.0.1", port: 9464 });
    assert.deepEqual(other.opened[0]?.address, { host: "0.0.0.0", port: 9465 });
    const { body } = await scrape(usual.opened[0].handler);
    assert.match(body, /^hail_repositories\{write_mode="shadow"\} 2$/mu);
    assert.match(body, /^hail_repositories\{write_mode="live"\} 0$/mu);
    await Promise.all([usual.reporting.close(), other.reporting.close()]);
    assert.equal(usual.sent.length, 0);
  });

  it("opens nothing in a process that ends before a scrape, and says so", async () => {
    const { reporting, opened, db, log } = setup({ exporter: "prometheus" }, { staysUp: false });
    reporting.start(db);
    await reporting.close();
    assert.equal(opened.length, 0);
    assert.deepEqual(log.names(), ["metrics.endpoint.skipped"]);
  });

  it("goes on without a port that is taken, says so once, and tries again", async () => {
    let tries = 0;
    const { reporting, clock, db, log } = setup(
      { exporter: "prometheus" },
      {
        listen: (_, { port }) => {
          tries += 1;
          if (tries === 4) return Promise.resolve({ port, close: () => Promise.resolve() });
          return Promise.reject(Object.assign(new Error("in use"), { code: "EADDRINUSE" }));
        },
      },
    );
    reporting.start(db);
    await settle();
    for (let round = 0; round < 3; round += 1) {
      clock.advance(30_000);
      await settle();
    }
    await reporting.close();
    assert.equal(tries, 4);
    assert.deepEqual(log.events, [
      { name: "metrics.listen.failed", fields: { port: 9464, code: "EADDRINUSE" } },
      { name: "metrics.listen.recovered", fields: { failures: 3 } },
      { name: "metrics.listening", fields: { port: 9464 } },
    ]);
  });

  it("answers a scrape while the database hangs, and reads it once for many scrapes", async () => {
    const { reporting, clock, opened } = setup({ exporter: "prometheus" });
    let reads = 0;
    reporting.start({
      query: () => {
        reads += 1;
        return new Promise(() => undefined);
      },
    });
    await settle();
    const scrapes = [scrape(opened[0]?.handler), scrape(opened[0]?.handler)];
    await settle();
    clock.advance(3_000);
    const statuses = (await Promise.all(scrapes)).map(({ status }) => status);
    assert.deepEqual(statuses, [200, 200]);
    assert.equal(reads, 1);
    await reporting.close();
  });

  it("counts what was switched off for longer than the setting, and nothing when that is 0", async () => {
    for (const [after, line] of [
      ["2d", "hail_pull_requests_off_for_long 3"],
      ["0", null],
    ] as const) {
      const usual = configOf({ exporter: "prometheus" });
      const config = { ...usual, notices: { ...usual.notices, stop_reminder: after } };
      const { reporting, opened } = setup({ exporter: "prometheus" }, { config });
      const asked: (readonly unknown[])[] = [];
      reporting.start({
        query: (text: string, values: readonly unknown[] = []) => {
          if (!text.includes("command_consent")) return Promise.resolve({ rows: [], rowCount: 0 });
          asked.push(values);
          return Promise.resolve({ rows: [{ count: 3 }], rowCount: 1 } as never);
        },
      });
      await settle();
      const { body } = await scrape(opened[0]?.handler);
      assert.deepEqual(asked, line === null ? [] : [[2 * 86_400]]);
      assert.equal(/^hail_pull_requests_off_for_long .*$/mu.exec(String(body))?.[0] ?? null, line);
      await reporting.close();
    }
  });

  it("does not read the database again for every request", async () => {
    const { reporting, clock, opened } = setup({ exporter: "prometheus" });
    let reads = 0;
    reporting.start({
      query: () => {
        reads += 1;
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
    });
    await settle();
    await scrape(opened[0]?.handler);
    const once = reads;
    await scrape(opened[0]?.handler);
    assert.equal(reads, once);
    clock.advance(5_000);
    await scrape(opened[0]?.handler);
    assert.equal(reads, 2 * once);
    await reporting.close();
  });
});

describe("metrics over StatsD, and none", () => {
  it("delivers what was counted before the process ends, under the configured prefix", async () => {
    const receiver = createSocket("udp4");
    try {
      const port = await new Promise<number>((resolve) => {
        receiver.bind(0, "127.0.0.1", () => {
          resolve(receiver.address().port);
        });
      });
      const received = new Promise<string>((resolve) => {
        receiver.once("message", (message) => {
          resolve(message.toString("utf8"));
        });
      });
      const { reporting, db } = setup(
        { exporter: "statsd", port, dialect: "dogstatsd", prefix: "bots.hail" },
        { staysUp: false },
      );
      reporting.start(db);
      reporting.metrics.inc("hail_notices_total", { kind: "gate-blocked" });
      await reporting.close();
      const lines = (await received).split("\n");
      assert.ok(lines.includes("bots.hail_notices_total:1|c|#kind:gate-blocked"), lines.join(" "));
      assert.ok(lines.includes("bots.hail_repositories:2|g|#write_mode:shadow"), lines.join(" "));
    } finally {
      receiver.close();
    }
  });

  it("does nothing at all without an exporter", async () => {
    const { reporting, clock, sent, opened, log } = setup({ exporter: "none" });
    reporting.start({ query: () => assert.fail("the database is not read") });
    reporting.metrics.inc("hail_notices_total", { kind: "gate-blocked" });
    await settle();
    assert.equal(clock.pendingTimers, 0);
    await reporting.close();
    assert.deepEqual([sent.length, opened.length, log.events.length], [0, 0, 0]);
  });
});
