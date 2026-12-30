import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  eventArrivalTasksOf,
  issuePollTasksOf,
  polledRepos,
} from "../../src/cli/compose/scheduled.js";
import { EXIT_FAILURE, runCli } from "../../src/cli/run.js";
import { parseConfig } from "../../src/config/parse.js";
import { minimal } from "../config/fixtures.js";
import type { Db } from "../../src/core/db.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryIssueSource } from "../fakes/memoryIssueSource.js";
import { MemoryLogger } from "../fakes/logger.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { testContext } from "./support.js";

const MINIMAL = readFileSync(new URL("../../examples/minimal.yaml", import.meta.url), "utf8");

async function poll(argv: readonly string[]) {
  const { context, err } = testContext({
    env: { HAIL_APP_ID: "1001", HAIL_WEBHOOK_SECRET: "invented-webhook-secret-value" },
    files: new FakeConfigFiles({ "hail.yaml": MINIMAL }),
  });
  return { code: await runCli(["poll", "--config", "hail.yaml", ...argv], context), err: err() };
}

describe("hail poll", () => {
  it("needs --once: there is no loop", async () => {
    const result = await poll([]);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /poll needs --once/u);
  });

  it("refuses when no served repository is polled, naming the setting", async () => {
    const result = await poll(["--once"]);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /^hail: poll cannot start: .*forges\.\*\.polling\.enabled/u);
  });
});

describe("polledRepos", () => {
  const forge = (enabled: boolean) => ({
    kind: "github",
    auth: { type: "token", token: "${secret:bot}" },
    bot_id: "4000",
    webhook: { enabled: false },
    polling: { enabled },
  });

  it("lists served repositories on forges with polling, whatever their mode", () => {
    const config = parseConfig(
      minimal({
        secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
        forges: { main: forge(true) },
        repos: {
          "octo-org/widgets": { mode: "shadow" },
          "octo-org/gadgets": { mode: "live" },
          "octo-org/gizmos": { mode: "off" },
        },
      }),
    );
    assert.deepEqual(
      polledRepos(config)
        .map((repo) => repo.slug)
        .sort(),
      ["octo-org/gadgets", "octo-org/widgets"],
    );
  });
});

describe("issuePollTasksOf", () => {
  const forge = (polling: object) => ({
    ...{ kind: "github", auth: { type: "token", token: "${secret:bot}" }, bot_id: "4000" },
    ...{ webhook: { enabled: true, secret: "${secret:hook}" }, polling },
  });
  const tasks = (polling: object) => {
    const config = parseConfig(
      minimal({
        secrets: { bot: "env:HAIL_BOT_CREDENTIAL", hook: "env:HAIL_HOOK" },
        forges: { main: forge(polling) },
        repos: {
          "octo-org/widgets": { build: { enabled: true } },
          "octo-org/gadgets": { build: { enabled: true } },
          "octo-org/docs": {},
        },
      }),
    );
    const host = new FakeCodeHost({ issueSource: new MemoryIssueSource() });
    const forges = { defaultForgeId: "main", get: () => host, ids: () => ["main"] };
    const base = { forges, db: null as unknown as Db, log: new MemoryLogger() };
    return issuePollTasksOf(config, base).map(({ task, everyMs }) => [task.id, everyMs / 60_000]);
  };

  it("is one task per code host, at its polling pace", () => {
    assert.deepEqual(tasks({ enabled: false }), [["build.issue-poll:main", 15]]);
    assert.deepEqual(tasks({ enabled: true, interval: "2m" }), [["build.issue-poll:main", 2]]);
  });
});

describe("eventArrivalTasksOf", () => {
  const arrivalTasks = (enabled: boolean) => {
    const config = parseConfig(
      minimal({
        secrets: { bot: "env:HAIL_BOT_CREDENTIAL", hook: "env:HAIL_HOOK" },
        forges: {
          main: {
            kind: "github",
            auth: { type: "token", token: "${secret:bot}" },
            bot_id: "4000",
            webhook: { enabled, secret: "${secret:hook}" },
            polling: { enabled: true },
          },
        },
        repos: { "octo-org/widgets": {} },
      }),
    );
    const host = new FakeCodeHost();
    const forges = { defaultForgeId: "main", get: () => host, ids: () => ["main"] };
    return eventArrivalTasksOf(config, {
      forges,
      db: null as unknown as Db,
      log: new MemoryLogger(),
    });
  };

  it("omits the task when webhooks are off", () => {
    assert.deepEqual(arrivalTasks(false), []);
  });

  it("omits the task when the host has no recent-delivery feed", () => {
    assert.deepEqual(arrivalTasks(true), []);
  });
});
