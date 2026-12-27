// The whole loop in live mode, with nothing injected: `hail worker` through
// runCli, a configuration file in mode live, and a code host that accepts
// writes and shows them on the next read. The shadow tests keep the host that
// knows no write.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { systemClock } from "../../src/cli/compose/runtime.js";
import { runCli } from "../../src/cli/run.js";
import { nodeConfigFiles } from "../../src/config/nodeFiles.js";
import { connectDb } from "../../src/core/db.js";
import { readMigrations } from "../../src/core/migrate.js";
import { testContext } from "../cli/support.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { makeOrigin, makeTempRoot } from "../workspace/support/harness.js";
import type { Origin, TempRoot } from "../workspace/support/harness.js";
import { startFakeGitHub } from "./support/fakeGitHub.js";
import type { FakeGitHub } from "./support/fakeGitHub.js";
import { LiveHost } from "./support/liveHost.js";

const AGENT = fileURLToPath(new URL("../cli/compose/fixtures/fakeAgent.mjs", import.meta.url));
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const MAIN = path.join(REPO, "src/cli/main.ts");
const SLUG = "octo-org/widgets";
const BRANCH = "feature/widget";
const CREDENTIAL = "invented-bot-credential-value";
const COMMENT = `POST /api/v3/repos/${SLUG}/issues/7/comments`;
const MERGE = `PUT /api/v3/repos/${SLUG}/pulls/7/merge`;

interface Opened {
  readonly root: TempRoot;
  readonly db: TestDb;
  readonly origin: Origin;
  readonly host: LiveHost;
  readonly github: FakeGitHub;
  readonly configFile: string;
  readonly record: string;
  readonly waitFile: string;
  /** The branch head when the pull request was opened. */
  readonly openedAt: string;
  hail(...argv: string[]): Promise<{ code: number; text: string }>;
  close(): Promise<void>;
}

const writesOf = (github: FakeGitHub): string[] =>
  github.seen
    .filter((request) => request.write)
    .map((request) => request.detail ?? `${request.method} ${request.path}`);

const inside = {
  enforcement: "sandboxed",
  reads_outside: "no",
  refusal_tried_on: { platforms: ["linux", "darwin", "win32"], from_version: "1.0.0" },
};

/** One live repository, its worker, and a host that remembers writes. Each test opens its own. */
async function open(options: {
  readonly widget?: number;
  readonly reads?: "no" | "yes";
  readonly fix?: boolean;
  readonly merge?: "direct" | "manual";
  /** Which agent waits until `waitFile` exists. */
  readonly wait?: "review" | "fix";
  /** How the two agents answer, when not as `judge` and `fix`. */
  readonly answers?: { readonly review: string; readonly fix: string };
}): Promise<Opened> {
  const root = await makeTempRoot();
  const db = await openTestDb();
  const origin = await makeOrigin(root);
  const host = await LiveHost.open(origin, options.widget ?? 2);
  const github = await startFakeGitHub(host);
  const dir = root.dir;
  const record = path.join(dir, "seen.jsonl");
  const waitFile = path.join(dir, "wait-for-the-test");
  await writeFile(record, "");
  const profile =
    options.reads === "yes" ? { enforcement: "sandboxed", reads_outside: "yes" } : inside;
  const adapter = async (mode: string, name: string): Promise<void> => {
    const args = [AGENT, mode, record];
    if (
      options.wait === mode ||
      (options.wait === "review" && mode === "judge") ||
      (options.wait === "fix" && mode === "fix")
    ) {
      args.push(waitFile);
    }
    await writeFile(
      path.join(dir, `${name}.json`),
      JSON.stringify({
        command: process.execPath,
        version_args: ["--version"],
        prompt: { via: "stdin" },
        args: [args],
        profiles: { "read-only": profile, "workspace-write": profile },
        auth: { api_key_env: ["EXAMPLE_AGENT_KEY"], "api-key": {} },
        output: { format: "text", final: { from: ["stdout"] } },
      }),
    );
  };
  await adapter(options.answers?.review ?? "judge", "judge");
  await adapter(options.answers?.fix ?? "fix", "fix");
  const audit = path.join(dir, "audit.mjs");
  await writeFile(audit, "console.log(JSON.stringify({ found: [] }));\n");
  const workspace = { root: path.join(dir, "work"), host_root: path.join(dir, "host") };
  await mkdir(workspace.root);
  await mkdir(workspace.host_root);
  const configFile = path.join(dir, "hail.config.json");
  const fix = options.fix !== false;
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
      checker: { type: "cli", adapter: "judge.json", auth: { mode: "api-key" } },
      ...(fix ? { writer: { type: "cli", adapter: "fix.json", auth: { mode: "api-key" } } } : {}),
    },
    workspace: { ...workspace, accept_detection_only: true, min_free_disk: "1B" },
    defaults: {
      trust: { maintainers: [{ id: "101", login: "alice" }] },
      roles: {
        review: { agents: ["checker"] },
        ...(fix ? { fix: { agents: ["writer"] } } : {}),
      },
      ...(fix ? {} : { fix: { enabled: false } }),
      ...(options.merge === undefined ? {} : { merge: { mode: options.merge } }),
      checks: { required: [{ name: "build", source: "app:4242" }] },
      security: {
        vulnerabilities: {
          sources: [
            {
              type: "command",
              name: "example-audit",
              run: [process.execPath, audit],
              mapping: { items: "found", id: "id", severity: "severity" },
            },
          ],
        },
      },
    },
    repos: { [SLUG]: { mode: "live" } },
  };
  await writeFile(configFile, JSON.stringify(config));
  const hail = async (...argv: string[]): Promise<{ code: number; text: string }> => {
    const { context, out, err } = testContext({
      env: {
        ...process.env,
        HAIL_BOT_CREDENTIAL: CREDENTIAL,
        HAIL_DATABASE_URL: testDatabaseUrl(),
      },
      files: nodeConfigFiles,
      connectDb,
      readMigrations: () => readMigrations(),
      fetch: (url, init) => fetch(url, init),
      clock: systemClock,
    });
    const code = await runCli([...argv, "--config", configFile, "--schema", db.schema], context);
    const text = out() + err();
    assert.equal(text.includes(CREDENTIAL), false);
    return { code, text };
  };
  return {
    root,
    db,
    origin,
    host,
    github,
    configFile,
    record,
    waitFile,
    openedAt: host.host.head,
    hail,
    close: async () => {
      await github.close();
      await db.close();
      await root.dispose();
    },
  };
}

const due = async (db: TestDb): Promise<boolean> => {
  const { rows } = await db.db.query(
    `SELECT 1 FROM job WHERE state = 'queued' AND available_at <= now()
     UNION ALL SELECT 1 FROM thread_wait WHERE expires_at <= now()`,
  );
  return rows.length > 0;
};

/** Lets a job a failure postponed become claimable. A healthy loop never needs it. */
const release = (db: TestDb): Promise<unknown> =>
  db.db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");

/** Runs what is due, one job per `hail worker --mode once`. */
async function runDue(world: Opened, allowFailure = false): Promise<string> {
  let text = "";
  for (let count = 0; count < 24; count += 1) {
    if (!(await due(world.db))) break;
    const once = await world.hail("worker", "--mode", "once", "--capabilities", "agent");
    text += once.text;
    if (!allowFailure)
      assert.equal(once.code, 0, `${once.text}\n${writesOf(world.github).join("\n")}`);
  }
  return text;
}

const quiet = async (world: Opened): Promise<string> => {
  const polled = await world.hail("poll", "--once");
  assert.equal(polled.code, 0, polled.text);
  return polled.text + (await runDue(world));
};

const agents = async (record: string): Promise<string[]> => {
  const lines = (await readFile(record, "utf8")).split("\n").filter((line) => line !== "");
  return lines.map((line) => String((JSON.parse(line) as { mode?: string }).mode));
};

const tip = (gitDir: string): string =>
  execFileSync("git", ["--git-dir", gitDir, "log", "-1", "--format=%s", BRANCH], {
    encoding: "utf8",
  }).trim();

// Each case has a database, a directory and a code host of its own, so they run side by side.
describe("the loop in live mode", { concurrency: 4, timeout: 600_000 }, () => {
  it("reviews a clean pull request, posts one comment, merges that head, and a second run writes nothing", async () => {
    const world = await open({});
    try {
      const text = await quiet(world);
      const writes = writesOf(world.github);
      assert.deepEqual(world.github.unknown, [], text);
      assert.deepEqual(writes, [COMMENT, MERGE], text);
      assert.deepEqual(
        world.host.merges.map((merge) => merge.sha),
        [world.openedAt],
        text,
      );
      assert.match(text, /"event":"worker\.live"/u);
      assert.match(
        text,
        /octo-org\/widgets: Hail writes there \(posts, fixes, branch updates, merges\)/u,
      );
      const again = await world.hail("worker", "--mode", "once", "--capabilities", "agent");
      assert.equal(again.code, 0, again.text);
      assert.deepEqual(writesOf(world.github), writes, again.text);
    } finally {
      await world.close();
    }
  });

  it("posts the finding, pushes the fix the scan saw, reviews that commit and merges it", async () => {
    const world = await open({ widget: 1 });
    try {
      const text = await quiet(world);
      const writes = writesOf(world.github);
      assert.deepEqual(world.github.unknown, [], `${text}\n${writes.join("\n")}`);
      const pushed = world.host.host.head;
      assert.notEqual(pushed, world.openedAt);
      assert.equal(tip(world.host.gitDir), "close the widget");
      assert.equal(
        world.github.gitPasswords.some((password) => password === CREDENTIAL),
        true,
      );
      const scanned = await world.db.db.query("SELECT head_sha FROM scan_result");
      const heads = scanned.rows.map((row) => String((row as { head_sha: string }).head_sha));
      assert.ok(heads.includes(pushed), heads.join(" "));
      assert.deepEqual(
        writes,
        [
          COMMENT,
          `GET /${SLUG}.git/info/refs?service=git-receive-pack`,
          `POST /${SLUG}.git/git-receive-pack`,
          COMMENT,
          COMMENT,
          MERGE,
        ],
        text,
      );
      assert.deepEqual(
        world.host.merges.map((merge) => merge.sha),
        [pushed],
      );
    } finally {
      await world.close();
    }
  });

  it("does not merge on a declined finding, and does after a review that a maintainer asked for", async () => {
    const world = await open({ widget: 1, answers: { review: "relent", fix: "decline" } });
    world.host.host.description = "Adds a widget.\n\nSpec: Keep the widget small";
    try {
      let text = await quiet(world);
      const bodies = (): string[] => world.host.host.comments.map((node) => String(node["body"]));
      assert.deepEqual(world.github.unknown, [], text);
      assert.deepEqual(await agents(world.record), ["relent", "decline"], text);
      assert.equal(world.host.merges.length, 0, text);
      assert.match(bodies().at(-1) ?? "", /description and comment `bot:review`/u, text);
      assert.equal(world.host.host.head, world.openedAt);
      // Another look alone changes nothing.
      text += await quiet(world);
      assert.deepEqual(await agents(world.record), ["relent", "decline"], text);

      world.host.say("bot:review");
      await release(world.db);
      text += await quiet(world);
      assert.deepEqual(world.github.unknown, [], text);
      assert.deepEqual(await agents(world.record), ["relent", "decline", "relent"], text);
      assert.equal(bodies().filter((body) => body.includes("New review of")).length, 1, text);
      assert.deepEqual(
        world.host.merges.map((merge) => merge.sha),
        [world.openedAt],
        text,
      );
    } finally {
      await world.close();
    }
  });

  it("posts the review and the ready note when it may not fix or merge, and nothing else", async () => {
    const world = await open({ fix: false, merge: "manual" });
    try {
      const text = await quiet(world);
      assert.deepEqual(world.github.unknown, [], text);
      assert.deepEqual(writesOf(world.github), [COMMENT, COMMENT], text);
      assert.deepEqual(world.host.merges, []);
      assert.match(text, /octo-org\/widgets: Hail writes there \(posts, branch updates\)/u);
    } finally {
      await world.close();
    }
  });

  it("answers bot:off and sends nothing after it", async () => {
    const world = await open({ widget: 1, wait: "review" });
    try {
      const polled = await world.hail("poll", "--once");
      assert.equal(polled.code, 0, polled.text);
      const running = runDue(world, true);
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && !(await agents(world.record)).includes("judge")) {
        await sleep(50);
      }
      world.host.say("bot:off");
      await writeFile(world.waitFile, "go\n");
      const text = await running;
      await release(world.db);
      const rest = await runDue(world, true);
      const bodies = world.host.host.comments.map((node) => String(node["body"]));
      assert.deepEqual(world.github.unknown, [], `${text}\n${rest}`);
      assert.deepEqual(
        bodies.map((body) => body.includes("Hail is off on this pull request")),
        [false, true],
        "the person's comment, and one answer to it",
      );
      assert.deepEqual(writesOf(world.github), [COMMENT], `${text}\n${rest}`);
      assert.deepEqual(world.host.merges, []);
    } finally {
      await world.close();
    }
  });

  it("does not merge while a hold stands, and merges once the hold is lifted", async () => {
    const world = await open({});
    try {
      const polled = await world.hail("poll", "--once");
      assert.equal(polled.code, 0, polled.text);
      let text = polled.text;
      for (
        let count = 0;
        count < 24 && !(text.includes('"event":"gate.passed"') && world.host.merges.length === 0);
        count += 1
      ) {
        if (!(await due(world.db))) break;
        const once = await world.hail("worker", "--mode", "once", "--capabilities", "agent");
        text += once.text;
        assert.equal(once.code, 0, once.text);
      }
      assert.match(text, /"event":"gate\.passed"/u);
      assert.equal(world.host.merges.length, 0, writesOf(world.github).join("\n"));
      world.host.say("bot:hold");
      await release(world.db);
      text += await runDue(world);
      assert.equal(world.host.merges.length, 0, text);
      world.host.say("bot:unhold");
      await release(world.db);
      text += await runDue(world);
      assert.deepEqual(world.github.unknown, [], text);
      assert.deepEqual(
        world.host.merges.map((merge) => merge.sha),
        [world.openedAt],
        text,
      );
      assert.equal(writesOf(world.github).filter((write) => write === MERGE).length, 1);
    } finally {
      await world.close();
    }
  });

  it("does not push over a commit a person made while the fixer ran, and reviews that commit", async () => {
    const world = await open({ widget: 1, wait: "fix" });
    try {
      const polled = await world.hail("poll", "--once");
      assert.equal(polled.code, 0, polled.text);
      const running = world.hail("worker", "--mode", "drain", "--capabilities", "agent");
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && !(await agents(world.record)).includes("fix"))
        await sleep(50);
      const person = await world.origin.commit(
        BRANCH,
        { "src/widget.ts": "const widget = 2;\n" },
        "a person edits",
      );
      world.host.onGitWrite();
      await writeFile(world.waitFile, "go\n");
      const ended = await running;
      assert.equal(ended.code, 0, ended.text);
      assert.deepEqual(world.github.unknown, [], ended.text);
      assert.equal(
        writesOf(world.github).some((write) => write.includes("git-receive-pack")),
        false,
        writesOf(world.github).join("\n"),
      );
      assert.equal(world.host.host.head, person);
      assert.deepEqual(
        world.host.merges.map((merge) => merge.sha),
        [person],
        ended.text,
      );
    } finally {
      await world.close();
    }
  });

  it("does not merge again when the answer to the merge was lost", async () => {
    const world = await open({});
    try {
      world.host.dropNextMerge = true;
      const text = await quiet(world);
      await release(world.db);
      const rest = await runDue(world);
      assert.deepEqual(world.github.unknown, [], `${text}\n${rest}`);
      assert.equal(world.host.merges.length, 1, writesOf(world.github).join("\n"));
      assert.equal(writesOf(world.github).filter((write) => write === MERGE).length, 1);
      assert.equal(world.host.merges[0]?.sha, world.openedAt);
      const jobs = await world.db.db.query(
        "SELECT state, outcome->>'reason' AS reason FROM job WHERE kind = 'run.merge' ORDER BY id",
      );
      const reasons = jobs.rows.map((row) => String((row as { reason: string | null }).reason));
      assert.ok(
        reasons.includes("merged") || reasons.some((reason) => reason.includes("merge")),
        reasons.join(" "),
      );
    } finally {
      await world.close();
    }
  });

  it("posts no second comment when the first answer was lost before it was recorded", async () => {
    const world = await open({});
    try {
      world.host.dropNextComment = true;
      const polled = await world.hail("poll", "--once");
      assert.equal(polled.code, 0, polled.text);
      let text = await runDue(world, true);
      const lost = await world.db.db.query("SELECT state FROM effect WHERE kind = 'review-post'");
      assert.deepEqual(lost.rows, [{ state: "attempted" }], text);
      // The job comes back later by itself; here it does at once, for as often as it looks.
      for (let look = 0; look < 4; look += 1) {
        await release(world.db);
        text += await runDue(world, true);
      }
      assert.deepEqual(world.github.unknown, [], text);
      assert.deepEqual(
        writesOf(world.github).filter((write) => write === COMMENT),
        [COMMENT],
        writesOf(world.github).join("\n"),
      );
      const effects = await world.db.db.query(
        "SELECT state FROM effect WHERE kind = 'review-post'",
      );
      assert.deepEqual(
        effects.rows.map((row) => String((row as { state: string }).state)),
        ["confirmed"],
      );
    } finally {
      await world.close();
    }
  });

  it("pushes once when its worker is killed between the push and the record of it", async () => {
    const world = await open({ widget: 1, wait: "fix" });
    try {
      const polled = await world.hail("poll", "--once");
      assert.equal(polled.code, 0, polled.text);
      const args = ["worker", "--mode", "drain", "--capabilities", "agent"];
      const place = ["--config", world.configFile, "--schema", world.db.schema];
      const child = spawn(process.execPath, ["--import", "tsx", MAIN, ...args, ...place], {
        cwd: REPO,
        env: {
          ...process.env,
          ...{ HAIL_BOT_CREDENTIAL: CREDENTIAL, HAIL_DATABASE_URL: testDatabaseUrl() },
        },
        stdio: "ignore",
      });
      const ended = new Promise<string | null>((resolve) =>
        child.on("close", (_, signal) => {
          resolve(signal);
        }),
      );
      world.host.onPushed = () => void child.kill("SIGKILL");
      await writeFile(world.waitFile, "go\n");
      await ended;
      const pushed = world.host.host.head;
      assert.notEqual(pushed, world.openedAt, "the fix was not pushed");
      const pushes = () =>
        writesOf(world.github).filter((write) => write === `POST /${SLUG}.git/git-receive-pack`);
      assert.equal(pushes().length, 1);
      // Who wrote the commit is on record before the push, and that it arrived only after it.
      const rows = await world.db.db.query(
        "SELECT kind FROM effect WHERE key = $1 AND kind IN ('fix-author', 'fix-push')",
        [pushed],
      );
      assert.deepEqual(rows.rows, [{ kind: "fix-author" }], "the worker was killed too late");

      // An hour later: the lease of the killed worker is over.
      await world.db.db.query(
        `UPDATE job SET claimed_at = claimed_at - interval '1 hour',
                        heartbeat_at = heartbeat_at - interval '1 hour' WHERE state = 'claimed'`,
      );
      await world.db.db.query(
        `UPDATE agent_run SET started_at = started_at - interval '1 hour',
                              heartbeat_at = heartbeat_at - interval '1 hour'`,
      );
      await world.db.db.query("UPDATE resource SET created_at = created_at - interval '1 hour'");
      await world.db.db.query(
        "UPDATE scheduled_task SET started_at = started_at - interval '1 hour'",
      );
      let text = "";
      for (let look = 0; look < 3; look += 1) {
        const again = await world.hail("poll", "--once");
        text += again.text;
        const drained = await world.hail("worker", "--mode", "drain", "--capabilities", "agent");
        text += drained.text;
        await release(world.db);
      }
      assert.deepEqual(world.github.unknown, [], text);
      assert.equal(pushes().length, 1, text);
      assert.equal(world.host.host.head, pushed);
      assert.deepEqual(
        world.host.merges.map((merge) => merge.sha),
        [pushed],
        text,
      );
      const bodies = world.host.host.comments.map((node) => String(node["body"]));
      assert.equal(new Set(bodies).size, bodies.length, "a comment was posted twice");
    } finally {
      await world.close();
    }
  });

  it("sends nothing more after the file is set back to shadow while a fix is in flight", async () => {
    const world = await open({ widget: 1, wait: "fix" });
    try {
      const polled = await world.hail("poll", "--once");
      assert.equal(polled.code, 0, polled.text);
      const running = world.hail("worker", "--mode", "drain", "--capabilities", "agent");
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && !(await agents(world.record)).includes("fix"))
        await sleep(50);
      const sent = writesOf(world.github);
      const file = await readFile(world.configFile, "utf8");
      await writeFile(world.configFile, file.replace('"mode":"live"', '"mode":"shadow"'));
      await sleep(1_500);
      await writeFile(world.waitFile, "go\n");
      const ended = await running;
      assert.equal(ended.code, 0, ended.text);
      assert.deepEqual(world.github.unknown, [], ended.text);
      const later = writesOf(world.github).slice(sent.length);
      assert.deepEqual(later, [], `${ended.text}\n${writesOf(world.github).join("\n")}`);
      assert.deepEqual(world.host.merges, []);
    } finally {
      await world.close();
    }
  });

  it("does not start, and writes nothing, when a public repository has an agent that can read outside", async () => {
    const world = await open({ reads: "yes" });
    try {
      const started = await world.hail("worker", "--mode", "once", "--capabilities", "agent");
      assert.notEqual(started.code, 0);
      assert.match(started.text, /public or its visibility could not be read/u);
      assert.deepEqual(world.github.unknown, [], started.text);
      assert.deepEqual(writesOf(world.github), []);
    } finally {
      await world.close();
    }
  });
});
