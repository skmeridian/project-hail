import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { systemClock } from "../../src/cli/compose/runtime.js";
import { runServe } from "../../src/cli/compose/serve.js";
import { parseConfig } from "../../src/config/parse.js";
import { connectDb } from "../../src/core/db.js";
import { readMigrations } from "../../src/core/migrate.js";
import { minimal } from "../config/fixtures.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { testRuntime } from "./support.js";

// `hail serve` on real sockets and the real tables: where the metrics are, and where they are not.

describe("the metrics of hail serve", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });

  it("have a port of their own, not the one that takes webhooks, and follow the configuration", async () => {
    await scratch.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, state)
       VALUES ('comment', 'd', 'octo-org/widgets#1', 'queued')`,
    );
    const raw = minimal({ observability: { metrics: { exporter: "prometheus" } } });
    let text = JSON.stringify(raw);
    let stop = (): void => undefined;
    const { runtime, lines } = testRuntime({
      env: {
        HAIL_WEBHOOK_SECRET: "invented-webhook-secret-value",
        HAIL_DATABASE_URL: testDatabaseUrl(),
      },
      files: { readText: () => Promise.resolve(text) },
      clock: systemClock,
      connectDb,
      readMigrations: () => readMigrations(),
      onStop: (listener) => {
        stop = listener;
        return () => undefined;
      },
    });
    const portOf = async (event: string): Promise<string> => {
      for (let turn = 0; turn < 500; turn += 1) {
        const line = lines
          .map((text) => JSON.parse(text) as Record<string, unknown>)
          .find((entry) => entry["event"] === event);
        if (line !== undefined) return String(line["port"]);
        await systemClock.sleep(20);
      }
      return assert.fail(`${event} was not logged`);
    };
    const config = parseConfig(raw);
    const serving = runServe(config, runtime, {
      ...{ host: "127.0.0.1", port: 0, metricsPort: 0, schema: scratch.schema },
      origin: { kind: "file", path: "hail.yaml", chosenBy: "default" },
    });
    try {
      const metrics = await portOf("metrics.listening");
      const webhooks = await portOf("server.listening");
      const page = await fetch(`http://127.0.0.1:${metrics}/metrics`);
      const body = await page.text();
      assert.equal(page.status, 200);
      assert.match(body, /^hail_queue_depth\{kind="comment",state="queued"\} 1$/mu);
      assert.match(body, /^hail_repositories\{write_mode=/mu);
      assert.doesNotMatch(body, /octo-org/u);
      const wrong = await fetch(`http://127.0.0.1:${webhooks}/metrics`);
      assert.notEqual(wrong.status, 200);
      assert.doesNotMatch(await wrong.text(), /hail_/u);

      // A delivery from a repository that was added to the file while the process runs.
      const added = JSON.stringify({
        ...raw,
        repos: { "octo-org/widgets": {}, "octo-org/gears": {} },
      });
      text = added;
      const sent = JSON.stringify({
        ...{ action: "opened", number: 3, sender: { id: 1001, login: "alice", type: "User" } },
        repository: {
          id: 8001,
          name: "gears",
          full_name: "octo-org/gears",
          owner: { login: "octo-org" },
        },
        pull_request: { number: 3, state: "open", labels: [] },
      });
      const sign = (secret: string) =>
        `sha256=${createHmac("sha256", secret).update(sent).digest("hex")}`;
      const deliver = async (signature: string) =>
        (
          await fetch(`http://127.0.0.1:${webhooks}/webhook/main`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-github-event": "pull_request",
              "x-github-delivery": "00000000-0000-4000-8000-000000000001",
              "x-hub-signature-256": signature,
            },
            body: sent,
          })
        ).status;
      const before = Number(/^hail_repositories\{write_mode="shadow"\} (\d+)$/mu.exec(body)?.[1]);
      assert.ok((await deliver(sign("invented-webhook-secret-value"))) < 300);
      assert.ok((await deliver(sign("another-invented-value"))) >= 400);
      const later = await (await fetch(`http://127.0.0.1:${metrics}/metrics`)).text();
      assert.ok(later.includes(`hail_repositories{write_mode="shadow"} ${String(before + 1)}\n`));
      assert.match(
        later,
        /^hail_webhook_deliveries_total\{forge="main",result="unverified"\} 1$/mu,
      );
      assert.match(
        later,
        /^hail_webhook_deliveries_total\{forge="main",result="(?!unverified)\w+"\} 1$/mu,
      );
    } finally {
      stop();
      await serving;
    }
  });
});
