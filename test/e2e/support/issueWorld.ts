import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { systemClock } from "../../../src/cli/compose/runtime.js";
import { runCli } from "../../../src/cli/run.js";
import { nodeConfigFiles } from "../../../src/config/nodeFiles.js";
import { connectDb } from "../../../src/core/db.js";
import { readMigrations } from "../../../src/core/migrate.js";
import { testContext } from "../../cli/support.js";
import { openTestDb, testDatabaseUrl } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { makeOrigin, makeTempRoot } from "../../workspace/support/harness.js";
import type { TempRoot } from "../../workspace/support/harness.js";
import { startFakeGitHub } from "./fakeGitHub.js";
import type { FakeGitHub } from "./fakeGitHub.js";
import type { BOB } from "./issueHost.js";
import { ALICE, IssueHost } from "./issueHost.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = path.join(REPO, "src", "cli", "main.ts");
const AGENT = fileURLToPath(new URL("../../cli/compose/fixtures/fakeAgent.mjs", import.meta.url));
export const SLUG = "octo-org/widgets";
const CREDENTIAL = "invented-bot-credential-value";

const inside = {
  enforcement: "sandboxed",
  reads_outside: "no",
  refusal_tried_on: { platforms: ["linux", "darwin", "win32"], from_version: "1.0.0" },
};

/** One database, one invented code host with one labelled issue, and the command line of Hail. */
export interface World {
  readonly root: TempRoot;
  readonly db: TestDb;
  readonly host: IssueHost;
  readonly github: FakeGitHub;
  readonly record: string;
  /** Starts `hail` as a process of its own, which can be killed. */
  start(...argv: string[]): ChildProcess;
  hail(...argv: string[]): Promise<{ code: number; text: string }>;
  close(): Promise<void>;
}

export async function open(
  options: {
    readonly build?: false;
    readonly mode?: "shadow";
    /** Each agent waits for the file `go-<mode>` before it answers. */
    readonly wait?: true;
    readonly labeler?: typeof BOB;
  } = {},
): Promise<World> {
  const root = await makeTempRoot();
  const db = await openTestDb();
  const origin = await makeOrigin(root);
  const host = new IssueHost(origin, options.labeler ?? ALICE);
  const github = await startFakeGitHub(host);
  const dir = root.dir;
  const record = path.join(dir, "agents.jsonl");
  await writeFile(record, "");
  for (const mode of ["plan", "build", "judge", "fix"]) {
    await writeFile(
      path.join(dir, `${mode}.json`),
      JSON.stringify({
        command: process.execPath,
        version_args: ["--version"],
        prompt: { via: "stdin" },
        args: [
          [AGENT, mode, record, ...(options.wait === true ? [path.join(dir, `go-${mode}`)] : [])],
        ],
        profiles: {
          "read-only": inside,
          "workspace-write": inside,
        },
        auth: { api_key_env: ["EXAMPLE_AGENT_KEY"], "api-key": {} },
        output: { format: "text", final: { from: ["stdout"] } },
      }),
    );
  }
  const workspace = { root: path.join(dir, "work"), host_root: path.join(dir, "host") };
  await mkdir(workspace.root);
  await mkdir(workspace.host_root);
  const configFile = path.join(dir, "hail.config.json");
  const config = {
    version: 1,
    secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
    routing: { instance_id: "hail-e2e" },
    forges: {
      main: {
        kind: "github",
        base_url: github.apiUrl,
        bot_id: "4000",
        auth: { type: "token", token: "${secret:bot}" },
        webhook: { enabled: false },
        polling: { enabled: true, interval: "1s" },
      },
    },
    agents: {
      planner: { type: "cli", adapter: "plan.json", auth: { mode: "api-key" } },
      builder: { type: "cli", adapter: "build.json", auth: { mode: "api-key" } },
      checker: { type: "cli", adapter: "judge.json", auth: { mode: "api-key" } },
      fixer: { type: "cli", adapter: "fix.json", auth: { mode: "api-key" } },
    },
    workspace: { ...workspace, accept_detection_only: true, min_free_disk: "1B" },
    defaults: {
      trust: { maintainers: [{ id: "101", login: "alice" }] },
      roles: {
        plan: { agents: ["planner"] },
        build: { agents: ["builder"] },
        review: { agents: ["checker"] },
        fix: { agents: ["fixer"] },
      },
      merge: { mode: "direct" },
      checks: {
        required: [{ name: "build", source: "app:4242" }],
        commands: [
          { name: "widget-test", run: [process.execPath, "--test", "test/widget.test.mjs"] },
        ],
        claim_tests: [
          {
            files: ["test/widget.test.mjs"],
            run: [
              process.execPath,
              "--test",
              "--test-name-pattern={name}",
              "--test-reporter=junit",
              "--test-reporter-destination={report}",
              "{file}",
            ],
            report: "junit",
          },
        ],
      },
      security: {
        vulnerabilities: {
          sources: [
            {
              type: "command",
              name: "example-audit",
              run: [process.execPath, "-e", "console.log(JSON.stringify({ found: [] }))"],
              mapping: { items: "found", id: "id", severity: "severity" },
            },
          ],
        },
      },
    },
    repos: {
      [SLUG]: {
        mode: options.mode ?? "live",
        ...(options.build === false ? {} : { build: { enabled: true } }),
      },
    },
  };
  await writeFile(configFile, JSON.stringify(config));
  const place = ["--config", configFile, "--schema", db.schema];
  const env = {
    ...process.env,
    HAIL_BOT_CREDENTIAL: CREDENTIAL,
    HAIL_DATABASE_URL: testDatabaseUrl(),
  };
  const hail = async (...argv: string[]) => {
    const { context, out, err } = testContext({
      env,
      // The same host as for a process of its own, or neither cleans up after the other.
      hostname: hostname(),
      files: nodeConfigFiles,
      connectDb,
      readMigrations: () => readMigrations(),
      fetch: (url, init) => fetch(url, init),
      clock: systemClock,
    });
    const code = await runCli([...argv, ...place], context);
    const text = out() + err();
    assert.equal(text.includes(CREDENTIAL), false);
    return { code, text };
  };
  return {
    root,
    db,
    host,
    github,
    record,
    start: (...argv) =>
      spawn(process.execPath, ["--import", "tsx", MAIN, ...argv, ...place], {
        ...{ cwd: REPO, env, stdio: "ignore" },
      }),
    hail,
    close: async () => {
      await github.close();
      await db.close();
      await root.dispose();
    },
  };
}

export const writesOf = (world: World): string[] =>
  world.github.seen
    .filter(({ write }) => write)
    .map(({ detail, method, path: requestPath }) => detail ?? `${method} ${requestPath}`);
/** A job that waits for its time is due now. */
const release = ({ db }: TestDb): Promise<unknown> =>
  db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");
export const agents = async (record: string): Promise<string[]> =>
  (await readFile(record, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => String((JSON.parse(line) as { mode: string }).mode));

/** Runs every job, and the regular tasks when there is none, until those find nothing either. */
export async function run(
  world: World,
  work: () => Promise<void> = async () => {
    const once = await world.hail("worker", "--mode", "once", "--capabilities", "agent");
    assert.equal(once.code, 0, once.text);
  },
): Promise<void> {
  const waiting = async (): Promise<boolean> =>
    (await world.db.db.query("SELECT 1 FROM job WHERE state = 'queued'")).rows.length > 0;
  for (let count = 0; count < 60; count += 1) {
    if (!(await waiting())) {
      for (const command of [["tick"], ["poll", "--once"]]) {
        const { code, text } = await world.hail(...command);
        assert.equal(code, 0, text);
      }
      const { rows } = await world.db.db.query(
        "SELECT 1 FROM job WHERE state = 'queued' AND kind <> 'reconcile.repo'",
      );
      if (rows.length === 0) return;
    }
    await release(world.db);
    await work();
  }
  assert.fail("the jobs never came to an end");
}

export const item = async ({ db }: World): Promise<unknown> =>
  (await db.db.query("SELECT state, pull_number FROM build_item")).rows;
