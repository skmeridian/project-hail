import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { Db, QueryResult, Queryable } from "../../src/core/db.js";
import {
  publishStatusCommand,
  ENV_WEBSITE_PUSH_SECRET,
} from "../../src/cli/commands/publishStatus.js";
import { ENV_READ_DATABASE_URL } from "../../src/cli/commands/status.js";
import { parseEnvelope } from "../../src/web/wire.js";
import { receive } from "../../src/web/receive.js";
import { HAIL_SIGNATURE_HEADER, HAIL_TIME_HEADER } from "../../src/web/signature.js";
import type { CliContext } from "../../src/cli/commands.js";
import type { ParsedArgs } from "../../src/cli/args.js";
import { testContext } from "./support.js";
import { FakeClock } from "../fakes/clock.js";

const minimal = readFileSync(new URL("../../examples/minimal.yaml", import.meta.url), "utf8");
const config = `${minimal.replace("repos:\n  octo-org/widgets:", "repos:\n  octo-org/gadgets: { mode: off }\n  octo-org/widgets:")}\nwebsite:\n  push:\n    url: https://status.example.com/snapshot\n    every: 2m\n    readers:\n      - accounts: ["1001"]\n        repos: all\n      - accounts: ["1002"]\n        repos: [octo-org/gadgets]\n`;
const secret = "invented-test-secret-with-more-than-32-characters";

/** A pull request whose number the website does not take. */
const BAD_ROW = {
  ...{
    threadKey: "octo-org/widgets#1",
    repo: "octo-org/widgets",
    number: -1,
    head: "a".repeat(40),
  },
  ...{ closedAt: null, shadow: false, optedInAt: "2026-01-01T00:00:00Z", job: null, agent: null },
  ...{ wait: null, stop: null, gate: null, decision: null, lastJob: null, holds: null, off: null },
  ...{ reviews: [], done: [], polled: null },
};

interface Reads {
  count: number;
  filters: unknown[];
  timeout?: boolean;
}

function dbFake(reads: Reads = { count: 0, filters: [] }, row?: object): Db {
  const query = <R extends object>(
    sql: string,
    params: readonly (
      string | number | boolean | null | Date | readonly string[] | readonly number[] | Uint8Array
    )[] = [],
  ): Promise<QueryResult<R>> => {
    if (sql.startsWith("SET statement_timeout")) reads.timeout = true;
    if (sql.includes("SELECT now() AS at"))
      return Promise.resolve({
        rows: [{ at: new Date("2026-01-01T00:00:00.000Z") } as R],
        rowCount: 1,
      });
    if (sql.includes('AS "withAgent"'))
      return Promise.resolve({
        rows: [
          {
            running: 0,
            withAgent: false,
            lastSign: null,
            stoppedCleanly: false,
            versions: [],
          } as R,
        ],
        rowCount: 1,
      });
    if (sql.includes("FROM thread t")) {
      reads.count += 1;
      reads.filters.push(params[0]);
      if (row !== undefined)
        return Promise.resolve({
          rows: [{ total: 1, facts: JSON.stringify(row) } as R],
          rowCount: 1,
        });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };
  const tx: Queryable = { query };
  return {
    query,
    transaction: (work) => work(tx),
    retry: (_safety, work) => work(1),
    close: () => Promise.resolve(),
  };
}

const args: ParsedArgs = { positionals: {}, flags: {}, help: false };

describe("hail publish-status", () => {
  it("sends exact signed bytes that receive accepts, with one read per reader entry", async () => {
    const reads: Reads = { count: 0, filters: [] };
    let request: { url: string; init: Parameters<CliContext["fetch"]>[1] } | undefined;
    const ctx = testContext({
      env: { [ENV_READ_DATABASE_URL]: "reader-url", [ENV_WEBSITE_PUSH_SECRET]: secret },
      clock: new FakeClock(new Date("2026-01-01T00:00:00.000Z")),
      files: { readText: () => Promise.resolve(config), listFiles: () => Promise.resolve([]) },
      connectDb: (options) => {
        assert.equal(options.connectionString, "reader-url");
        assert.equal(options.schema, "hail_read");
        return dbFake(reads);
      },
      fetch: (url, init) => {
        request = { url, init };
        return Promise.resolve({
          status: 200,
          headers: { forEach: () => undefined },
          text: () => assert.fail("response body must not be read"),
        });
      },
    });
    assert.equal(await publishStatusCommand.run(ctx.context, args), 0);
    assert.equal(reads.count, 2);
    assert.equal(reads.timeout, true, "a read that hangs ends");
    assert.deepEqual(reads.filters, [["octo-org/widgets"], []]);
    assert.equal(request?.init.method, "PUT");
    assert.equal(request?.init.redirect, "manual");
    assert.equal(request?.url, "https://status.example.com/snapshot");
    const raw = request?.init.body;
    assert.equal(typeof raw, "string");
    const result = receive({
      raw: new TextEncoder().encode(raw ?? ""),
      headers: {
        time: request?.init.headers[HAIL_TIME_HEADER] ?? "",
        signature: request?.init.headers[HAIL_SIGNATURE_HEADER] ?? "",
      },
      secrets: [secret],
      now: new Date("2026-01-01T00:00:00.000Z"),
      stored: null,
    });
    assert.equal(result.kind, "store");
    assert.equal(result.kind === "store" ? result.envelope.views.length : 0, 2);
  });

  it("requires the reader URL even when the full database URL is present", async () => {
    let connected = false;
    const ctx = testContext({
      env: { HAIL_DATABASE_URL: "must-not-be-used" },
      connectDb: () => {
        connected = true;
        return dbFake();
      },
    });
    assert.equal(await publishStatusCommand.run(ctx.context, args), 1);
    assert.equal(connected, false);
    assert.match(ctx.err(), new RegExp(ENV_READ_DATABASE_URL));
    assert.doesNotMatch(ctx.err(), /must-not-be-used/u);
  });

  it("refuses an omitted website push without making a request", async () => {
    const ctx = testContext({
      env: { [ENV_READ_DATABASE_URL]: "reader-url", [ENV_WEBSITE_PUSH_SECRET]: secret },
      files: {
        readText: () => Promise.resolve(`${minimal}\nwebsite: {}\n`),
        listFiles: () => Promise.resolve([]),
      },
      fetch: () => assert.fail("no request without website.push"),
    });
    assert.equal(await publishStatusCommand.run(ctx.context, args), 1);
    assert.match(ctx.err(), /website\.push is not configured/u);
  });

  it("handles each website status class and never follows redirects or prints request details", async () => {
    const cases = [
      { status: 201, code: 0, text: "sent 2 views, 0 entries, 0 left out" },
      { status: 409, code: 0, text: "has a newer report already" },
      {
        status: 401,
        code: 1,
        text: "the secrets differ or the clocks are more than 5 minutes apart",
      },
      { status: 413, code: 1, text: "status 413" },
      {
        status: 422,
        code: 1,
        text: "the website's version may be older or newer than this Hail's",
      },
      { status: 500, code: 1, text: "status 500" },
      { status: 302, code: 1, text: "status 302" },
    ] as const;
    for (const item of cases) {
      const ctx = testContext({
        env: { [ENV_READ_DATABASE_URL]: "reader-url", [ENV_WEBSITE_PUSH_SECRET]: secret },
        files: { readText: () => Promise.resolve(config), listFiles: () => Promise.resolve([]) },
        connectDb: () => dbFake(),
        fetch: () =>
          Promise.resolve({
            status: item.status,
            headers: { forEach: () => undefined },
            text: () => assert.fail("response body must not be read"),
          }),
      });
      assert.equal(await publishStatusCommand.run(ctx.context, args), item.code);
      assert.ok(`${ctx.out()}${ctx.err()}`.includes(item.text));
      assert.doesNotMatch(`${ctx.out()}${ctx.err()}`, /status\.example\.com|invented-test-secret/u);
    }
    const failed = testContext({
      env: { [ENV_READ_DATABASE_URL]: "reader-url", [ENV_WEBSITE_PUSH_SECRET]: secret },
      files: { readText: () => Promise.resolve(config), listFiles: () => Promise.resolve([]) },
      connectDb: () => dbFake(),
      fetch: () => Promise.reject(new Error("https://status.example.com/secret")),
    });
    assert.equal(await publishStatusCommand.run(failed.context, args), 1);
    assert.equal(failed.err(), "hail: the website could not be reached\n");
  });

  it("says by how much the clock is wrong when the website refuses the signature", async () => {
    const at = (date: string | null) =>
      testContext({
        env: { [ENV_READ_DATABASE_URL]: "reader-url", [ENV_WEBSITE_PUSH_SECRET]: secret },
        clock: new FakeClock(new Date("2026-01-01T00:00:00.000Z")),
        files: { readText: () => Promise.resolve(config), listFiles: () => Promise.resolve([]) },
        connectDb: () => dbFake(),
        fetch: () =>
          Promise.resolve({
            status: 401,
            headers: {
              forEach: (take: (value: string, name: string) => void) => {
                if (date !== null) take(date, "Date");
              },
            },
            text: () => assert.fail("response body must not be read"),
          }),
      });
    for (const [date, text] of [
      ["Wed, 31 Dec 2025 23:40:00 GMT", /clock is 20 minutes ahead of/u],
      ["Thu, 01 Jan 2026 00:10:00 GMT", /clock is 10 minutes behind/u],
      ["Thu, 01 Jan 2026 00:00:30 GMT", /the secrets differ$/mu],
      ["nonsense", /secrets differ or the clocks/u],
    ] as const) {
      const ctx = at(date);
      assert.equal(await publishStatusCommand.run(ctx.context, args), 1);
      assert.match(ctx.err(), text);
    }
  });

  it("goes without entries when one does not pass, says where, and still ends as failed", async () => {
    let sent = "";
    const ctx = testContext({
      env: { [ENV_READ_DATABASE_URL]: "reader-url", [ENV_WEBSITE_PUSH_SECRET]: secret },
      files: { readText: () => Promise.resolve(config), listFiles: () => Promise.resolve([]) },
      connectDb: () => dbFake(undefined, BAD_ROW),
      fetch: (_, init) => {
        sent = init.body ?? "";
        return Promise.resolve({
          status: 200,
          headers: { forEach: () => undefined },
          text: () => assert.fail("response body must not be read"),
        });
      },
    });
    assert.equal(await publishStatusCommand.run(ctx.context, args), 1);
    assert.match(ctx.err(), /own check at views\.0\.snapshot\.pullRequests\.entries\.0\.number/u);
    const parsed = parseEnvelope(sent);
    assert.ok(parsed.ok);
    const [view] = parsed.envelope.views;
    assert.deepEqual(
      [view?.snapshot.pullRequests.shown, view?.snapshot.pullRequests.total],
      [0, 1],
    );
  });
});
