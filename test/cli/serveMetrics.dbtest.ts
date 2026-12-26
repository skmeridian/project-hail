import assert from "node:assert/strict";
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

  it("have a port of their own and are not on the port that takes webhooks", async () => {
    await scratch.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, state)
       VALUES ('comment', 'd', 'octo-org/widgets#1', 'queued')`,
    );
    let stop = (): void => undefined;
    const { runtime, lines } = testRuntime({
      env: {
        HAIL_WEBHOOK_SECRET: "invented-webhook-secret-value",
        HAIL_DATABASE_URL: testDatabaseUrl(),
      },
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
    const config = parseConfig(minimal({ observability: { metrics: { exporter: "prometheus" } } }));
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
    } finally {
      stop();
      await serving;
    }
  });
});
