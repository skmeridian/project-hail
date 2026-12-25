import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openTestDb, testDatabaseUrl } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { makeOrigin, makeTempRoot } from "../../workspace/support/harness.js";
import type { TempRoot } from "../../workspace/support/harness.js";
import { startFakeGitHub } from "./fakeGitHub.js";
import type { FakeGitHub } from "./fakeGitHub.js";
import { WidgetHost } from "./widgetHost.js";

const AGENT = fileURLToPath(new URL("../../cli/compose/fixtures/fakeAgent.mjs", import.meta.url));
const MAIN = fileURLToPath(new URL("../../../src/cli/main.ts", import.meta.url));
const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const SLUG = "octo-org/widgets";
const CREDENTIAL = "invented-bot-credential-value";

interface Ended {
  readonly code: number | null;
  readonly text: string;
}
type Row = Record<string, unknown>;

/**
 * The whole loop as an operator gets it: `hail poll --once` and `hail worker`
 * as real processes, with the configuration's defaults and the real limits,
 * against Postgres. Only the code host, the agents and the audit tool are
 * stand-ins, each at its outer boundary.
 */
export class Loop {
  root!: TempRoot;
  db!: TestDb;
  host!: WidgetHost;
  github!: FakeGitHub;
  configFile = "";
  record = "";

  static async start(mode: "live" | "shadow"): Promise<Loop> {
    const loop = new Loop();
    loop.root = await makeTempRoot();
    loop.db = await openTestDb();
    loop.host = await WidgetHost.open(await makeOrigin(loop.root));
    loop.github = await startFakeGitHub(loop.host);
    const { dir } = loop.root;
    loop.record = path.join(dir, "seen.jsonl");
    await writeFile(loop.record, "");
    const profile = { "read-only": "judge", "workspace-write": "fix" };
    for (const [name, script] of Object.entries(profile)) {
      await writeFile(
        path.join(dir, `${script}.json`),
        JSON.stringify({
          command: process.execPath,
          prompt: { via: "stdin" },
          args: [[AGENT, script, loop.record]],
          profiles: { [name]: { enforcement: "sandboxed" } },
          auth: { api_key_env: ["EXAMPLE_AGENT_KEY"], "api-key": {} },
          output: { format: "text", final: { from: ["stdout"] } },
        }),
      );
    }
    const audit = path.join(dir, "audit.mjs");
    await writeFile(audit, "console.log(JSON.stringify({ found: [] }));\n");
    const workspace = { root: path.join(dir, "work"), host_root: path.join(dir, "host") };
    await mkdir(workspace.root);
    await mkdir(workspace.host_root);
    loop.configFile = path.join(dir, "hail.config.yaml");
    const agent = (script: string) => ({
      ...{ type: "cli", adapter: `${script}.json`, auth: { mode: "api-key" } },
    });
    // Only what has no default, and what this host needs.
    const config = {
      version: 1,
      secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
      routing: { instance_id: "hail-e2e" },
      forges: {
        main: {
          ...{ kind: "github", base_url: loop.github.apiUrl, bot_id: "4000" },
          auth: { type: "token", token: "${secret:bot}" },
          ...{ webhook: { enabled: false }, polling: { enabled: true } },
        },
      },
      agents: { checker: agent("judge"), writer: agent("fix") },
      workspace: { ...workspace, accept_detection_only: true },
      defaults: {
        trust: { maintainers: [{ id: "101", login: "alice" }] },
        roles: { review: { agents: ["checker"] }, fix: { agents: ["writer"] } },
        checks: { required: [{ name: "build", source: "app:4242" }] },
        security: {
          vulnerabilities: {
            sources: [
              {
                ...{ type: "command", name: "example-audit", run: [process.execPath, audit] },
                mapping: { items: "found", id: "id", severity: "severity" },
              },
            ],
          },
        },
      },
      repos: { [SLUG]: { mode } },
    };
    await writeFile(loop.configFile, JSON.stringify(config));
    return loop;
  }

  async close(): Promise<void> {
    await this.github.close();
    await this.db.close();
    await this.root.dispose();
  }

  /** Runs one `hail` command in a process of its own. */
  hail(...argv: string[]): Promise<Ended> {
    const args = ["--import", "tsx", MAIN, ...argv, "--schema", this.db.schema];
    const child = spawn(process.execPath, args, {
      cwd: REPO,
      env: {
        ...process.env,
        ...{ HAIL_BOT_CREDENTIAL: CREDENTIAL, HAIL_DATABASE_URL: testDatabaseUrl() },
        ...{ HAIL_CONFIG_FILE: this.configFile },
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString()));
    return new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => {
        assert.ok(!text.includes(CREDENTIAL));
        resolve({ code, text });
      });
    });
  }

  async poll(): Promise<void> {
    const { code, text } = await this.hail("poll", "--once");
    assert.equal(code, 0, text);
  }

  drain(): Promise<Ended> {
    return this.hail("worker", "--mode", "drain", "--capabilities", "agent");
  }

  /** What happened, as `kind reason`, in the order it was queued. */
  async story(): Promise<string[]> {
    const { rows } = await this.db.db.query(
      "SELECT kind, state, outcome->>'reason' AS reason FROM job ORDER BY id",
    );
    return (rows as Row[]).map(
      ({ kind, state, reason }) => `${String(kind)} ${String(state === "done" ? reason : state)}`,
    );
  }

  async agents(): Promise<string[]> {
    const lines = (await readFile(this.record, "utf8")).split("\n").filter((line) => line !== "");
    return lines.map((line) => String((JSON.parse(line) as Row)["mode"]));
  }

  async trace(text: string): Promise<string> {
    return [text, "JOBS", ...(await this.story()), "AGENTS", ...(await this.agents())].join("\n");
  }

  writes(): string[] {
    return this.github.seen.filter(({ write }) => write).map((r) => `${r.method} ${r.path}`);
  }
}
