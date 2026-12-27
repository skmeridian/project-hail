import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { composeForges, forgesInUse, writeModeFor } from "../../../src/cli/compose/forges.js";
import { exhaustedNotice, failureNotice } from "../../../src/cli/compose/exhaustedNotice.js";
import { composeWorker } from "../../../src/cli/compose/root.js";
import {
  assertGitVersion,
  assertRootIsolation,
  assertSchemaCurrent,
  liveSentence,
  liveWrites,
  servedRepos,
  warnUncheckedFixes,
} from "../../../src/cli/compose/startChecks.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { composeSecrets } from "../../../src/cli/compose/secrets.js";
import { weakestWriteEnforcement } from "../../../src/config/checks/workerStart.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { HailConfig } from "../../../src/config/types.js";
import type { Db } from "../../../src/core/db.js";
import { migrationChecksum } from "../../../src/core/migrate.js";
import type { Job } from "../../../src/core/types.js";
import { isShadowId } from "../../../src/forge/writeGuard.js";
import type { RootProbe } from "../../../src/workspace/preflight.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeConfigFiles } from "../../fakes/configFiles.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { memoryFetch, testRuntime } from "../support.js";

const ENV = {
  HAIL_BOT_CREDENTIAL: "invented-bot-credential-value",
  HAIL_READ_CREDENTIAL: "invented-read-credential-value",
  HAIL_WEBHOOK_SECRET: "invented-webhook-secret-value",
  HAIL_DATABASE_URL: "postgres://db.invalid/hail?application_name=invented-marker-value",
};

const MAIN_FORGE = {
  kind: "github",
  auth: { type: "token", token: "${secret:bot}" },
  bot_id: "4000",
  webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" },
};

/** A token-authenticated GitHub forge and one repository in the given mode. */
function config(mode: "live" | "shadow" | "off", patch: Raw = {}): HailConfig {
  return parseConfig(
    minimal({
      secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
      forges: { main: MAIN_FORGE },
      routing: { instance_id: "hail-test" },
      repos: { "octo-org/widgets": { mode } },
      ...patch,
    }),
  );
}

const REPO = { forgeId: "main", slug: "octo-org/widgets" };
const secretsFor = (cfg: HailConfig) =>
  composeSecrets(cfg, { env: ENV, files: new FakeConfigFiles(), now: () => new Date(0) });

async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof ComposeError, `expected a ComposeError, got ${String(error)}`);
    for (const value of Object.values(ENV)) {
      assert.ok(!error.message.includes(value), "a refusal repeated an environment value");
    }
    return error.message;
  }
  return assert.fail("expected composition to be refused");
}

describe("the git a worker finds", () => {
  const check = (capabilities: readonly ("workspace" | "agent")[], output: string | null) => {
    const warnings: string[] = [];
    let asked = 0;
    const gitVersion = (): Promise<string> => {
      asked += 1;
      return output === null ? Promise.reject(new Error("not found")) : Promise.resolve(output);
    };
    const warn = (text: string): number => warnings.push(text);
    const run = () =>
      assertGitVersion({}, { capabilities: new Set(capabilities), warn, gitVersion });
    return { run, warnings, asked: () => asked };
  };

  it("must be new enough for a worker that makes checkouts", async () => {
    for (const version of ["2.38.0", "2.39.5", "3.0.0"]) {
      const found = check(["workspace"], `git version ${version}\n`);
      await found.run();
      assert.deepEqual(found.warnings, []);
    }
    const old = check(["workspace", "agent"], "git version 2.37.9");
    assert.match(await refusal(old.run), /git 2\.37 is too old: install 2\.38/u);
    const none = check(["workspace"], null);
    assert.match(await refusal(none.run), /needs git 2\.38 or later/u);
  });

  it("is only warned about when it names no version", async () => {
    const found = check(["workspace"], "something else");
    await found.run();
    assert.match(found.warnings.join(""), /^WARNING: .*names no version/u);
  });

  it("is not asked for by a worker for short jobs", async () => {
    const found = check([], "git version 1.0");
    await found.run();
    assert.equal(found.asked(), 0);
  });
});

describe("writeModeFor", () => {
  it("is live or shadow only for a listed, served repository on its own forge", () => {
    assert.equal(writeModeFor(config("live"))(REPO), "live");
    assert.equal(writeModeFor(config("shadow"))(REPO), "shadow");
    assert.equal(writeModeFor(config("shadow"))({ ...REPO, slug: "Octo-Org/Widgets" }), "shadow");
    assert.equal(writeModeFor(config("off"))(REPO), "off");
    assert.equal(writeModeFor(config("live"))({ ...REPO, slug: "octo-org/other" }), "off");
    assert.equal(writeModeFor(config("live"))({ ...REPO, forgeId: "elsewhere" }), "off");
    const unowned = config("live", { routing: { instance_id: "hail-test", owned_repos: [] } });
    assert.equal(writeModeFor(unowned)(REPO), "off");
    assert.deepEqual(forgesInUse(unowned), []);
    assert.deepEqual(servedRepos(unowned), []);
  });
});

describe("composeSecrets", () => {
  it("resolves references and registers every value for redaction", async () => {
    const secrets = secretsFor(config("shadow"));
    assert.equal(await secrets.read("${secret:bot}"), ENV.HAIL_BOT_CREDENTIAL);
    assert.equal(await secrets.read("${env:HAIL_WEBHOOK_SECRET}"), ENV.HAIL_WEBHOOK_SECRET);
    assert.equal(await secrets.read(1001), "1001");
    assert.equal(await secrets.read("plain-text"), "plain-text");
    const scrubbed = secrets.registry.scrub(
      `a ${ENV.HAIL_BOT_CREDENTIAL} b ${ENV.HAIL_WEBHOOK_SECRET}`,
    );
    assert.ok(!scrubbed.includes("invented-"), scrubbed);
  });

  it("reads a declared secret from a file and from a command", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hail-secrets-"));
    try {
      const file = path.join(dir, "widget.txt");
      await writeFile(file, "invented-file-value\n", { mode: 0o600 });
      const script = "process.stdout.write('invented-command-value')";
      const secrets = secretsFor(
        config("shadow", {
          secrets: {
            bot: "env:HAIL_BOT_CREDENTIAL",
            stored: `file:${file}`,
            asked: { source: "exec:client", command: [process.execPath, "-e", script] },
          },
        }),
      );
      assert.equal(await secrets.read("${secret:stored}"), "invented-file-value");
      assert.equal(await secrets.read("${secret:asked}"), "invented-command-value");
      const both = "invented-file-value invented-command-value";
      assert.doesNotMatch(secrets.registry.scrub(both), /invented-/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("composeForges", () => {
  const deps = (cfg: HailConfig, fetch = memoryFetch()) => ({
    net: fetch,
    log: new MemoryLogger(),
    build(this: { net: ReturnType<typeof memoryFetch>; log: MemoryLogger }) {
      return composeForges(cfg, {
        secrets: secretsFor(cfg),
        fetch: this.net.fetch,
        clock: new FakeClock(),
        log: this.log,
      });
    },
  });

  it("hands out a host whose writes are held back in shadow mode: logged, never sent", async () => {
    const setup = deps(config("shadow"));
    const forges = await setup.build();
    assert.deepEqual(forges.ids(), ["main"]);
    assert.equal(forges.defaultForgeId, "main");
    const comment = await forges
      .get("main")
      .comments.post({ kind: "pr", repo: REPO, number: 7 }, "hello");
    assert.ok(isShadowId(comment.id), "a shadow write must return a stand-in, not a real id");
    assert.deepEqual(setup.net.seen, [], "shadow mode sent a request");
    const would = setup.log.events.filter((event) => event.name === "effect.would");
    assert.equal(would.length, 1);
    assert.equal(would[0]?.fields["op"], "comments.post");
  });

  it("refuses a write to a repository that is off or not listed", async () => {
    const setup = deps(config("shadow"));
    const host = (await setup.build()).get("main");
    const other = { forgeId: "main", slug: "octo-org/other" };
    await assert.rejects(
      host.comments.post({ kind: "pr", repo: other, number: 1 }, "x"),
      /WriteRefused|refused/u,
    );
    assert.deepEqual(setup.net.seen, []);
  });

  it("sends reads with the bot credential and never logs it", async () => {
    const url = "https://api.github.com/repos/octo-org/widgets";
    const setup = deps(
      config("shadow"),
      memoryFetch({ [`GET ${url}`]: { default_branch: "main" } }),
    );
    const host = (await setup.build()).get("main");
    assert.equal(await host.repo.defaultBranch(REPO), "main");
    assert.deepEqual(
      setup.net.seen.map((request) => request.method),
      ["GET"],
    );
    assert.ok(!JSON.stringify(setup.log.events).includes(ENV.HAIL_BOT_CREDENTIAL));
  });

  it("lets a shadowed repository be fetched with a read-only credential, and with no other", async () => {
    const plain = deps(config("shadow"));
    const identity = (await plain.build()).get("main").identity;
    assert.equal(await identity.gitCredentials(REPO), null, "this token could push");

    const auth = { ...MAIN_FORGE.auth, read_token: "${secret:reader}" };
    const setup = deps(
      config("shadow", {
        secrets: { bot: "env:HAIL_BOT_CREDENTIAL", reader: "env:HAIL_READ_CREDENTIAL" },
        forges: { main: { ...MAIN_FORGE, auth } },
      }),
    );
    const reading = (await setup.build()).get("main").identity;
    const fetching = await reading.gitCredentials(REPO);
    assert.equal(fetching?.password, ENV.HAIL_READ_CREDENTIAL);
    assert.equal(fetching.access, "read");
    const pushing = await reading.pushCredentials(REPO);
    assert.ok(!Object.values(ENV).includes(pushing.password), "shadow mode gave out a push token");
  });

  it("names the setting of a credential that cannot be read, is empty or is no key", async () => {
    const refusedWith = async (auth: Raw, secrets: Raw): Promise<string> => {
      const cfg = config("shadow", { secrets, forges: { main: { ...MAIN_FORGE, auth } } });
      return refusal(() => deps(cfg).build());
    };
    const token = { type: "token", token: "${secret:bot}" };
    assert.equal(
      await refusedWith(token, { bot: "env:HAIL_NOT_SET" }),
      "forges.main.auth.token cannot be read: secret 'bot': environment variable HAIL_NOT_SET is not set",
    );
    const reader = { ...token, read_token: "${secret:reader}" };
    assert.match(
      await refusedWith(reader, { bot: "env:HAIL_BOT_CREDENTIAL", reader: "file:/no/such.txt" }),
      /^forges\.main\.auth\.read_token cannot be read: secret 'reader': the file does not exist/u,
    );
    const app = { type: "app", app_id: 1001, private_key: "${secret:key}" };
    assert.equal(
      await refusedWith(app, { key: "env:HAIL_BOT_CREDENTIAL" }),
      "forges.main.auth.private_key: the app private key could not be parsed as a PEM private key",
    );
  });

  it("refuses a forge kind that is not composed, but only when a served repository needs it", async () => {
    const gitlab = {
      kind: "gitlab",
      auth: { type: "token", token: "${env:HAIL_BOT_CREDENTIAL}" },
      bot_id: "4001",
      webhook: { secret: "${env:HAIL_WEBHOOK_SECRET}" },
    };
    const raw = (mode: string): Raw =>
      minimal({
        default_forge: "main",
        forges: { main: MAIN_FORGE, other: gitlab },
        routing: { instance_id: "hail-test" },
        secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
        repos: {
          "octo-org/widgets": { mode: "shadow" },
          "octo-group/gears": { forge: "other", mode },
        },
      });
    const message = await refusal(() => deps(parseConfig(raw("shadow"))).build());
    assert.match(message, /forges\.other: kind gitlab is not wired/u);
    assert.deepEqual((await deps(parseConfig(raw("off"))).build()).ids(), ["main"]);
  });
});

describe("workspace isolation preflight", () => {
  const probe = (writable: boolean): RootProbe => ({
    platform: "linux",
    stat: () => Promise.resolve({ uid: 1, gid: 1, mode: 0o700 }),
    canWrite: () => Promise.resolve(writable),
  });
  const roots = { root: "/srv/hail/work", host_root: "/srv/hail/host" };
  const workspace = new Set(["workspace", "agent"] as const);
  const check = (
    cfg: HailConfig,
    capabilities: ReadonlySet<"workspace" | "agent">,
    writable = true,
  ) => {
    const warnings: string[] = [];
    return {
      warnings,
      run: () =>
        assertRootIsolation(cfg, {
          capabilities,
          warn: (text) => warnings.push(text),
          rootProbe: probe(writable),
        }),
    };
  };

  it("warns at start when verify_checks has no commands to run", () => {
    const warned = (
      patch: Raw,
      mode: "shadow" | "off" = "shadow",
      names = ["workspace", "agent"],
    ) => {
      const lines: string[] = [];
      const cfg = config(mode, { repos: { "octo-org/widgets": { mode, ...patch } } });
      const capabilities = new Set(names) as ReadonlySet<"workspace" | "agent">;
      warnUncheckedFixes(cfg, { capabilities, warn: (text) => lines.push(text) });
      return lines.join("");
    };
    assert.match(warned({}), /WARNING: fixes are pushed UNCHECKED for octo-org\/widgets/u);
    assert.equal(warned({ checks: { commands: [{ name: "unit", run: ["make", "test"] }] } }), "");
    assert.equal(warned({ fix: { verify_checks: false } }), "");
    assert.equal(warned({ fix: { enabled: false } }), "");
    assert.equal(warned({}, "off"), "");
    assert.equal(warned({}, "shadow", []), "");
  });

  it("reads the weakest enforcement a write role accepts", () => {
    assert.equal(weakestWriteEnforcement(config("shadow")), "prompt-only");
    const strict = config("shadow", {
      defaults: {
        trust: { maintainers: [{ id: "1001" }] },
        roles: {
          review: { agents: ["helper"] },
          fix: { agents: ["helper"], min_enforcement: "sandboxed" },
        },
      },
    });
    assert.equal(weakestWriteEnforcement(strict), "sandboxed");
    const reviewOnly = config("shadow", {
      defaults: {
        trust: { maintainers: [{ id: "1001" }] },
        roles: { review: { agents: ["helper"] } },
        fix: { enabled: false },
      },
    });
    assert.equal(weakestWriteEnforcement(reviewOnly), null);
  });

  it("does not apply to a worker that cannot run workspace jobs", async () => {
    await check(config("shadow"), new Set()).run();
  });

  it("refuses write roles when the roots are not configured", async () => {
    const message = await refusal(check(config("shadow"), workspace).run);
    assert.match(message, /^ {2}- workspace\.root is not set$/mu);
    assert.match(message, /^ {2}- workspace\.host_root is not set$/mu);
  });

  it("says everything that is wrong with the directories at once, whatever the roles are", async () => {
    const missing: RootProbe = { ...probe(true), stat: () => Promise.resolve(null) };
    const nested = config("shadow", {
      workspace: { root: "/srv/hail", host_root: "/srv/hail/host" },
    });
    const options = { capabilities: workspace, warn: () => undefined, rootProbe: missing };
    const message = await refusal(() => assertRootIsolation(nested, options));
    assert.match(message, /^ {2}- workspace\.root: the directory does not exist/mu);
    assert.match(message, /^ {2}- workspace\.host_root: the directory does not exist/mu);
    assert.match(message, /^ {2}- workspace\.root and workspace\.host_root: .*roots-overlap/mu);
    assert.doesNotMatch(message, /host-root-missing/u, "one problem is said once");

    const reviewOnly = config("shadow", {
      defaults: {
        trust: { maintainers: [{ id: "1001" }] },
        roles: { review: { agents: ["helper"] } },
        fix: { enabled: false },
      },
      workspace: roots,
    });
    assert.match(
      await refusal(() => assertRootIsolation(reviewOnly, options)),
      /workspace\.root:/u,
    );
    await check(reviewOnly, workspace).run();
  });

  it("refuses when an unsandboxed agent can write the host root, unless detection only is accepted", async () => {
    const message = await refusal(check(config("shadow", { workspace: roots }), workspace).run);
    assert.match(message, /host-root-writable-by-agent/u);

    const accepted = check(
      config("shadow", { workspace: { ...roots, accept_detection_only: true } }),
      workspace,
    );
    await accepted.run();
    assert.match(accepted.warnings.join(""), /WARNING: agents are not kept out of the host root/u);

    await check(config("shadow", { workspace: roots }), workspace, false).run();
  });

  it("never accepts overlapping roots, even with detection only accepted", async () => {
    const overlapping = config("shadow", {
      workspace: { root: "/srv/hail", host_root: "/srv/hail/host", accept_detection_only: true },
    });
    assert.match(await refusal(check(overlapping, workspace).run), /roots-overlap/u);
  });
});

describe("composeWorker refusals", () => {
  it("refuses agent jobs without the two workspace directories before it opens the database", async () => {
    // No role writes a workspace here, so the isolation check has nothing to say.
    const noFixer = config("shadow", {
      defaults: {
        trust: { maintainers: [{ id: "101", login: "alice" }] },
        roles: { review: { agents: ["helper"] } },
        fix: { enabled: false },
      },
    });
    const { runtime } = testRuntime({
      env: ENV,
      connectDb: () => assert.fail("the database is not opened"),
    });
    const message = await refusal(() =>
      composeWorker(noFixer, runtime, {
        mode: "once",
        capabilities: new Set(["workspace", "agent"]),
        warn: () => undefined,
        gitVersion: () => Promise.resolve("git version 2.38.0"),
      }),
    );
    assert.match(message, /workspace\.root and workspace\.host_root/u);
  });

  const compose = (
    cfg: HailConfig,
    env: Record<string, string> = ENV,
    capabilities: ReadonlySet<"workspace" | "agent"> = new Set(),
    git = "2.38.0",
  ) => {
    const warnings: string[] = [];
    const { runtime, lines } = testRuntime({ env });
    return {
      warnings,
      lines,
      run: () =>
        composeWorker(cfg, runtime, {
          mode: "once",
          capabilities,
          warn: (text) => warnings.push(text),
          gitVersion: () => Promise.resolve(`git version ${git}`),
        }),
    };
  };

  it("does not start for agent jobs with an old git, before it opens anything", async () => {
    const roots = { root: "/srv/hail/work", host_root: "/srv/hail/host" };
    const cfg = config("shadow", { workspace: { ...roots, accept_detection_only: true } });
    const agent = compose(cfg, ENV, new Set(["workspace", "agent"]), "2.37.1");
    assert.match(await refusal(agent.run), /^git 2\.37 is too old: install 2\.38 or later/u);
    assert.deepEqual(agent.lines, [], "nothing may be logged or opened after a refusal");
    // A worker for short jobs runs no git: it gets as far as the next thing that is missing.
    const short = compose(cfg, {}, new Set(), "2.37.1");
    assert.doesNotMatch(await refusal(short.run), /git/u);
  });

  it("warns about fixes without a check before it opens anything", async () => {
    const roots = { root: "/srv/hail/work", host_root: "/srv/hail/host" };
    const cfg = config("shadow", { workspace: { ...roots, accept_detection_only: true } });
    const attempt = compose(cfg, {}, new Set(["workspace", "agent"]));
    await assert.rejects(attempt.run);
    assert.match(attempt.warnings.join(""), /fixes are pushed UNCHECKED for octo-org\/widgets/u);
  });

  it("needs routing.instance_id", async () => {
    const cfg = config("shadow", { routing: {} });
    assert.match(await refusal(compose(cfg).run), /routing\.instance_id: is required/u);
  });

  it("reaches the database for a GitHub repository in live mode", async () => {
    const attempt = compose(config("live"));
    await assert.rejects(attempt.run, /no database in this test/u);
  });

  it("refuses a live repository of another code host before anything is built", async () => {
    const attempt = compose(
      config("live", { forges: { main: { ...MAIN_FORGE, kind: "gitlab" } } }),
    );
    const message = await refusal(attempt.run);
    assert.match(
      message,
      /repos\["octo-org\/widgets"\]\.mode: is live, and only a GitHub repository can be: the writes of gitlab were never tried/u,
    );
    assert.doesNotMatch(message, /not wired/u);
    assert.deepEqual(attempt.lines, [], "nothing may be logged or opened after a refusal");
    assert.deepEqual(attempt.warnings, []);
  });

  it("needs the database URL and names only the variable", async () => {
    const env = Object.fromEntries(
      Object.entries(ENV).filter(([name]) => name !== "HAIL_DATABASE_URL"),
    );
    assert.equal(await refusal(compose(config("shadow"), env).run), "HAIL_DATABASE_URL is not set");
  });

  it("asks the database before it refuses because no repository is served", async () => {
    // It may still have merge-queue entries to take out; the refusal itself is tested end to end.
    const attempt = compose(config("off"));
    await assert.rejects(attempt.run, /no database in this test/u);
  });
});

describe("what a worker says it will write", () => {
  const trust = { maintainers: [{ id: "1001", login: "alice" }] };

  it("names posts, fixes, branch updates and merges for a live repository", () => {
    const lines = liveWrites(config("live"));
    assert.deepEqual(lines, [
      { repo: "octo-org/widgets", steps: ["posts", "fixes", "branch updates", "merges"] },
    ]);
    assert.equal(
      liveSentence(lines[0] ?? { repo: "", steps: [] }),
      "octo-org/widgets: Hail writes there (posts, fixes, branch updates, merges)",
    );
    assert.deepEqual(liveWrites(config("shadow")), []);
  });

  it("leaves out a step the settings do not take", () => {
    const quiet = config("live", {
      defaults: {
        trust,
        roles: { review: { agents: ["helper"] } },
        fix: { enabled: false },
        merge: { mode: "manual" },
        sync: { policy: "never" },
      },
    });
    assert.deepEqual(liveWrites(quiet), [{ repo: "octo-org/widgets", steps: ["posts"] }]);
    const dry = config("live", {
      defaults: {
        trust,
        roles: { review: { agents: ["helper"] }, fix: { agents: ["helper"] } },
        merge: { mode: "dry-run" },
      },
    });
    assert.deepEqual(liveWrites(dry)[0]?.steps, ["posts", "fixes", "branch updates"]);
  });
});

describe("exhaustedNotice", () => {
  const job = (kind: string): Job =>
    ({ id: "7", kind, threadKey: "octo-org/widgets#3", payload: {} }) as Job;

  it("queues one notice job for a stopped job and none for a notice job", () => {
    const [notice, ...rest] = exhaustedNotice(job("run.merge"), "attempts-exhausted");
    assert.deepEqual(rest, []);
    assert.deepEqual(notice, {
      kind: "run.notice",
      threadKey: "octo-org/widgets#3",
      dedupeKey: "octo-org/widgets#3:run.notice:job-failed:run.merge:attempts-exhausted",
      payload: {
        notice: "job-failed",
        failedJobId: "7",
        failedKind: "run.merge",
        reason: "attempts-exhausted",
      },
    });
    assert.deepEqual(exhaustedNotice(job("run.notice"), "claims-abandoned"), []);
  });

  it("leaves the notice of a scan to the gate, whether it failed or was used up", () => {
    const scan = { ...job("run.scan"), payload: { headSha: "a".repeat(40) } };
    const lease = { jobId: "7", workerId: "host-a:1:g1", attempt: 1, token: "t" };
    const outcome = { kind: "failed", summary: "it broke" } as const;
    const [used] = exhaustedNotice(scan, "attempts-exhausted");
    assert.deepEqual(exhaustedNotice(scan, "requeue-limit"), [used]);
    assert.equal(used?.kind, "run.merge");
    assert.deepEqual(used.payload, { headSha: "a".repeat(40), scanFailed: true });
    assert.deepEqual(failureNotice({ job: scan, lease }, outcome), used);
    const other = { ...job("run.fixer"), payload: {} };
    assert.equal(failureNotice({ job: other, lease }, outcome)?.kind, "run.notice");
  });
});

describe("the schema check before a worker starts", () => {
  const shipped = [
    { name: "001_a.sql", sql: "CREATE TABLE a ();" },
    { name: "002_b.sql", sql: "CREATE TABLE b ();" },
  ];
  /** A database that records the given migrations and counts how often it was closed. */
  const dbWith = (rows: readonly { name: string; checksum: string | null }[]) => {
    const state = { closed: 0 };
    const db: Db = {
      query: <R extends object>(text: string) => {
        const result = text.includes("to_regclass")
          ? [{ present: true, checksum: true }]
          : [...rows];
        return Promise.resolve({ rows: result as R[], rowCount: result.length });
      },
      transaction: () => assert.fail("a status read opens no transaction"),
      retry: (_safety, fn) => fn(1),
      close: () => {
        state.closed += 1;
        return Promise.resolve();
      },
    };
    return { db, state };
  };
  const recorded = shipped.map((m) => ({ name: m.name, checksum: migrationChecksum(m.sql) }));
  const runtime = { readMigrations: () => Promise.resolve(shipped) };
  const refusal = async (rows: readonly { name: string; checksum: string | null }[]) => {
    const { db, state } = dbWith(rows);
    const error = await assertSchemaCurrent(db, runtime).then(
      () => assert.fail("expected a refusal"),
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof ComposeError);
    assert.equal(state.closed, 1, "the pool is closed on a refusal");
    return error.message;
  };

  it("passes when every shipped migration is recorded unchanged, and leaves the pool open", async () => {
    const { db, state } = dbWith(recorded);
    await assertSchemaCurrent(db, runtime);
    assert.equal(state.closed, 0);
  });

  it("refuses a database that is behind, naming hail migrate", async () => {
    assert.match(
      await refusal(recorded.slice(0, 1)),
      /1 migration\(s\) are not applied; run `hail migrate`/u,
    );
  });

  it("refuses a database that is ahead of this build, naming the unknown file", async () => {
    const message = await refusal([...recorded, { name: "003_c.sql", checksum: "x" }]);
    assert.match(message, /does not know \(003_c\.sql\)/u);
    assert.match(message, /hail migrate/u);
  });

  it("refuses when an applied migration was edited, naming the file", async () => {
    const message = await refusal([
      recorded[0] ?? assert.fail(),
      { name: "002_b.sql", checksum: "x" },
    ]);
    assert.match(message, /differ from the shipped files \(002_b\.sql\)/u);
    assert.match(message, /hail migrate/u);
  });
});
