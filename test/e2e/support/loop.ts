import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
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

/** A row of `shadow_decision`, with the fields of its JSON beside the columns. */
export interface DecisionRow {
  readonly head: string;
  readonly commit: string;
  readonly outcome: string;
  readonly decisions: number;
  readonly because: readonly { condition: string; reason: string }[];
  readonly onlyIf: readonly { condition: string; reason: string; names?: readonly string[] }[];
  readonly review: { source: string; commit: string; verdict: string } | null;
  readonly external: { source: string; commit: string; verdict: string } | null;
  readonly notice: { reason: string } | null;
}

/** One job that ran, and every decision on record when it had ended. */
export interface Stage {
  readonly job: string;
  readonly decisions: readonly DecisionRow[];
}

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

  /** @param widget what the pull request sets the widget to; the fake reviewer calls 2 closed. */
  static async start(
    mode: "live" | "shadow",
    widget = 1,
    options: {
      /** The external reviewer is an agent that Hail runs. Default: a check. */
      readonly localReviewer?: boolean;
      /** The `budgets.limits` section. */
      readonly limits?: readonly Readonly<Record<string, unknown>>[];
      /** The `website` section. */
      readonly website?: Readonly<Record<string, unknown>>;
    } = {},
  ): Promise<Loop> {
    const loop = new Loop();
    loop.root = await makeTempRoot();
    loop.db = await openTestDb();
    loop.host = await WidgetHost.open(await makeOrigin(loop.root), widget);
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
      agents: { checker: agent("judge"), writer: agent("fix"), other: agent("judge") },
      reviewers: {
        "second-opinion":
          options.localReviewer === true
            ? { type: "agent", agents: ["other"] }
            : { type: "status-check", check: "second-opinion", source: "app:4343" },
      },
      ...(options.limits === undefined ? {} : { budgets: { limits: options.limits } }),
      ...(options.website === undefined ? {} : { website: options.website }),
      workspace: { ...workspace, accept_detection_only: true },
      defaults: {
        trust: { maintainers: [{ id: "101", login: "alice" }] },
        roles: { review: { agents: ["checker"] }, fix: { agents: ["writer"] } },
        external_review: { reviewers: ["second-opinion"] },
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
    return this.start(...argv).ended;
  }

  /** Starts one `hail` command and leaves the process to the caller, who may kill it. */
  start(...argv: string[]): { readonly child: ChildProcess; readonly ended: Promise<Ended> } {
    const args = ["--import", "tsx", MAIN, ...argv, "--schema", this.db.schema];
    const child = spawn(process.execPath, args, {
      cwd: REPO,
      env: {
        ...process.env,
        ...{
          HAIL_BOT_CREDENTIAL: CREDENTIAL,
          HAIL_WEBHOOK_SECRET: "invented-webhook-secret-value",
          HAIL_DATABASE_URL: testDatabaseUrl(),
        },
        ...{ HAIL_CONFIG_FILE: this.configFile },
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString()));
    const ended = new Promise<Ended>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => {
        assert.ok(!text.includes(CREDENTIAL));
        resolve({ code, text });
      });
    });
    return { child, ended };
  }

  async poll(): Promise<void> {
    const { code, text } = await this.hail("poll", "--once");
    assert.equal(code, 0, text);
  }

  /**
   * Runs what is due, one job per process, and reads the record of decisions
   * after each.
   */
  async stages(): Promise<{ readonly stages: readonly Stage[]; readonly text: string }> {
    const stages: Stage[] = [];
    let text = "";
    // More jobs than any story here has: a loop that never ends must fail, not hang.
    for (let count = 0; count < 20 && (await this.due()); count += 1) {
      const before = await this.ended();
      const once = await this.hail("worker", "--mode", "once", "--capabilities", "agent");
      text += once.text;
      assert.equal(once.code, 0, await this.trace(text));
      const ran = (await this.ended()).filter(({ id }) => !before.some((job) => job.id === id));
      const job = ran.map(({ step }) => step).join(", ");
      stages.push({ job, decisions: await this.decisions() });
    }
    assert.ok(!(await this.due()), await this.trace(text));
    return { stages, text };
  }

  /** Lets the time limit of every wait pass, as an operator's clock would. */
  async endWaits(): Promise<void> {
    await this.db.db.query("UPDATE thread_wait SET expires_at = now()");
  }

  /** Moves what budgets and pauses go by one day back, and lets every waiting job look again. */
  async nextDay(): Promise<void> {
    const { db } = this.db;
    await db.query("UPDATE usage_ledger SET started_at = started_at - interval '1 day'");
    await db.query("UPDATE breaker SET until = until - interval '1 day'");
    await db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");
  }

  private async due(): Promise<boolean> {
    const { rows } = await this.db.db.query(
      `SELECT 1 FROM job WHERE state = 'queued' AND available_at <= now()
       UNION ALL SELECT 1 FROM thread_wait WHERE expires_at <= now()`,
    );
    return rows.length > 0;
  }

  private async ended(): Promise<{ id: string; step: string }[]> {
    const { rows } = await this.db.db.query(
      "SELECT id, kind, state, outcome->>'reason' AS reason FROM job WHERE state NOT IN ('queued', 'claimed')",
    );
    return (rows as Row[]).map(({ id, kind, state, reason }) => ({
      id: String(id),
      step: `${String(kind)} ${String(state === "failed" ? state : reason)}`,
    }));
  }

  async decisions(): Promise<DecisionRow[]> {
    const { rows } = await this.db.db.query(
      "SELECT head_sha, commit_sha, outcome, decisions, detail FROM shadow_decision ORDER BY first_at",
    );
    return (rows as Row[]).map(({ head_sha, commit_sha, outcome, decisions, detail }) => ({
      ...(detail as Omit<DecisionRow, "head" | "commit" | "outcome" | "decisions">),
      ...{ head: String(head_sha), commit: String(commit_sha), outcome: String(outcome) },
      decisions: Number(decisions),
    }));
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

  /** Every run a budget counts: the agent and whether its real use is on record. */
  async runs(): Promise<string[]> {
    const { rows } = await this.db.db.query(
      "SELECT runner, state FROM usage_ledger ORDER BY started_at",
    );
    return (rows as Row[]).map((row) => Object.values(row).join(" "));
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
