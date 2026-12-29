import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import type { Command } from "../../src/cli/commands.js";
import { COMMANDS, EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from "../../src/cli/run.js";
import type { ConnectOptions, Db, Queryable } from "../../src/core/db.js";
import type { Migration } from "../../src/core/migrate.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";

/** The example with the one choice made that it leaves open. */
const MINIMAL = readFileSync(
  new URL("../../examples/minimal.yaml", import.meta.url),
  "utf8",
).replace("# accept_detection_only: true", "accept_detection_only: true");

interface Run {
  code: number;
  out: string;
  err: string;
}

async function capture(
  argv: readonly string[],
  options: {
    files?: Readonly<Record<string, string>>;
    env?: Readonly<Record<string, string>>;
    commands?: readonly Command[];
    connectDb?: (options: ConnectOptions) => Db;
    migrations?: Migration[];
  } = {},
): Promise<Run> {
  let out = "";
  let err = "";
  const code = await runCli(
    argv,
    {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      env: options.env ?? {},
      files: new FakeConfigFiles(options.files ?? {}),
      createFile: () => assert.fail("no file is written in this test"),
      readFrom: () => assert.fail("no file is read in this test"),
      connectDb: options.connectDb ?? (() => assert.fail("no database in this test")),
      readMigrations: () => Promise.resolve(options.migrations ?? []),
      fetch: () => assert.fail("no network in this test"),
      probeClone: () => assert.fail("no git in this test"),
      clock: new FakeClock(),
      startedAt: new FakeClock().now(),
      hostname: "host-a",
      pid: 1,
      platform: process.platform,
      arch: "x64",
      node: "22.14.0",
      onStop: () => () => undefined,
      version: "1.2.3",
    },
    options.commands,
  );
  return { code, out, err };
}

describe("runCli", () => {
  it("prints the version", async () => {
    for (const flag of ["--version", "-V"]) {
      assert.deepEqual(await capture([flag]), { code: EXIT_OK, out: "hail 1.2.3\n", err: "" });
    }
  });

  it("prints help for --help, -h, help and no arguments, listing every command", async () => {
    for (const argv of [["--help"], ["-h"], ["help"], []]) {
      const result = await capture(argv);
      assert.equal(result.code, EXIT_OK);
      assert.match(result.out, /^hail 1\.2\.3 - HAIL: Human AI Loop\n/);
      assert.match(result.out, /pre-alpha/);
      for (const command of COMMANDS) {
        assert.ok(result.out.includes(`hail ${command.path.join(" ")}`), command.path.join(" "));
      }
      assert.equal(result.err, "");
    }
  });

  it("rejects an unknown command with a usage error on stderr", async () => {
    const result = await capture(["frobnicate"]);
    assert.equal(result.code, EXIT_USAGE);
    assert.equal(result.out, "");
    assert.match(result.err, /unknown command "frobnicate"/);
    assert.match(result.err, /hail --help/);
  });

  it("names the commands under an incomplete command", async () => {
    const result = await capture(["config"]);
    assert.equal(result.code, EXIT_USAGE);
    assert.match(result.err, /did you mean: config check/);
  });

  it("quotes control characters in the echoed argument", async () => {
    const result = await capture(["\u001b[31mred"]);
    assert.equal(result.code, EXIT_USAGE);
    assert.ok(!result.err.includes("\u001b"), "raw escape character must not be echoed");
  });

  it("never echoes the value of an option it does not know", async () => {
    for (const argv of [["--tokn=hunter2-value"], ["config", "check", "--tokn=hunter2-value"]]) {
      const result = await capture(argv);
      assert.equal(result.code, EXIT_USAGE);
      assert.match(result.err, /unknown option "--tokn"/);
      assert.ok(!(result.out + result.err).includes("hunter2"), "an option's value was echoed");
    }
  });

  it("prints a command's own help and does not run it", async () => {
    const result = await capture(["config", "check", "--help"]);
    assert.equal(result.code, EXIT_OK);
    assert.match(result.out, /^Usage: hail config check \[<file>\] \[options\]\n/);
    assert.match(result.out, /--strict/);
  });

  it("reports an unexpected failure by kind, without the error's text", async () => {
    const boom: Command = {
      path: ["boom"],
      summary: "fails",
      flags: [],
      positionals: [],
      run: () => Promise.reject(new TypeError("the detail that must stay out")),
    };
    const result = await capture(["boom"], { commands: [boom] });
    assert.equal(result.code, EXIT_FAILURE);
    assert.equal(result.err, "hail: boom failed unexpectedly (TypeError)\n");
  });
});

describe("hail config check", () => {
  it("exits 0 and prints the effective settings for a valid file", async () => {
    const result = await capture(["config", "check", "hail.yaml"], {
      files: { "hail.yaml": MINIMAL },
    });
    assert.equal(result.code, EXIT_OK, result.err);
    assert.match(result.out, /^checked file "hail\.yaml"\nconfiguration is valid\n/);
    assert.match(result.out, /\nagents of octo-org\/widgets:\n {2}review: /);
    assert.match(result.out, /\ninstallation:\n/);
    assert.match(result.out, /\nrepo octo-org\/widgets:\n/);
    assert.equal(result.err, "");
  });

  it("exits 1 for a file that loads and that hail worker refuses, and still prints the rest", async () => {
    const result = await capture(["config", "check", "hail.yaml"], {
      files: {
        "hail.yaml": MINIMAL.replace("{ mode: shadow }", "{ merge: { mode: auto-merge } }"),
      },
    });
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.out, /\nhail worker does not start with it \(1\):\n {2}- repos\[/u);
    assert.match(result.out, /\nrepo octo-org\/widgets:\n/);
  });

  it("exits 1 and names the setting for an invalid file", async () => {
    const result = await capture(["config", "check", "hail.yaml"], {
      files: { "hail.yaml": `${MINIMAL}\nno_such_section: 1\n` },
    });
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.out, /configuration is NOT valid/);
    assert.match(result.out, /no_such_section/);
  });

  it("exits 1 when the file cannot be read, without the system's error text", async () => {
    const result = await capture(["config", "check", "missing.yaml"]);
    assert.equal(result.code, EXIT_FAILURE);
    assert.equal(result.out, "");
    assert.match(result.err, /cannot read file "missing\.yaml"/);
    assert.ok(!result.err.includes("ENOENT") && !result.err.includes("no such file"));
  });

  it("reads the configuration from the environment and never prints an environment value", async () => {
    const inline = await capture(["config", "check"], { env: { HAIL_CONFIG: MINIMAL } });
    assert.equal(inline.code, EXIT_OK, inline.err);
    assert.match(inline.out, /^checked environment variable HAIL_CONFIG \(yaml\)\n/);

    const env = { HAIL_CONFIG_FILE: "/srv/private-place/hail.yaml" };
    const named = await capture(["config", "check"], { env });
    assert.equal(named.code, EXIT_FAILURE);
    assert.match(named.err, /cannot read the file named by HAIL_CONFIG_FILE/);
    assert.ok(
      !(named.out + named.err).includes("private-place"),
      "an environment value was printed",
    );
  });

  it("refuses an ambiguous source", async () => {
    const result = await capture(["config", "check"], {
      env: { HAIL_CONFIG: MINIMAL, HAIL_CONFIG_FILE: "x.yaml" },
    });
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /not both/);
  });

  it("with --strict exits 1 on a warning and 0 without one", async () => {
    const clean = MINIMAL;
    const warned = clean.replace(/^secrets:$/mu, "secrets:\n  unused_one: env:UNUSED_NAME");
    assert.notEqual(warned, clean);
    const files = { "warned.yaml": warned, "clean.yaml": clean };
    const lax = await capture(["config", "check", "warned.yaml"], { files });
    assert.equal(lax.code, EXIT_OK, lax.out);
    assert.match(lax.out, /warnings \(1\)/);
    assert.equal(
      (await capture(["config", "check", "warned.yaml", "--strict"], { files })).code,
      EXIT_FAILURE,
    );
    assert.equal(
      (await capture(["config", "check", "clean.yaml", "--strict"], { files })).code,
      EXIT_OK,
    );
  });

  it("refuses a surplus argument and an unknown option", async () => {
    assert.equal((await capture(["config", "check", "a.yaml", "b.yaml"])).code, EXIT_USAGE);
    assert.equal((await capture(["config", "check", "--nope"])).code, EXIT_USAGE);
  });
});

/** A database that records statements and remembers which migrations were recorded, with their checksums. */
function fakeDb(recorded: Map<string, string>, log: string[], failOn?: string): Db {
  const tx: Queryable = {
    query: (text: string, params: readonly unknown[] = []) => {
      log.push(text);
      if (failOn !== undefined && text === failOn) {
        return Promise.reject(
          Object.assign(new Error("syntax error near hunter2-value"), { code: "42601" }),
        );
      }
      if (text.includes("to_regclass('schema_migration')")) {
        return Promise.resolve({ rows: [{ present: true, checksum: true }], rowCount: 1 });
      }
      if (text.startsWith("SELECT name, checksum FROM schema_migration")) {
        const rows = [...recorded].map(([name, checksum]) => ({ name, checksum }));
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      if (text.startsWith("INSERT INTO schema_migration")) {
        recorded.set(String(params[0]), String(params[1]));
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  } as Queryable;
  return {
    ...tx,
    transaction: (fn) => fn(tx),
    retry: (_safety, fn) => fn(1),
    close: () => {
      log.push("close");
      return Promise.resolve();
    },
  };
}

describe("hail migrate", () => {
  const migrations: Migration[] = [
    { name: "002_b.sql", sql: "CREATE TABLE b ()" },
    { name: "001_a.sql", sql: "CREATE TABLE a ()" },
  ];
  const env = { HAIL_DATABASE_URL: "postgres://db.invalid/hail?application_name=hunter2-value" };

  it("applies pending migrations in order, reports them, and is a no-op the second time", async () => {
    const recorded = new Map<string, string>();
    const log: string[] = [];
    const seen: ConnectOptions[] = [];
    const connectDb = (options: ConnectOptions): Db => {
      seen.push(options);
      return fakeDb(recorded, log);
    };
    const first = await capture(["migrate"], { env, connectDb, migrations });
    assert.equal(first.code, EXIT_OK, first.err);
    assert.equal(
      first.out,
      "applied 001_a.sql\napplied 002_b.sql\nmigrations: 2 applied, 0 already in place\n",
    );
    assert.equal(seen[0]?.connectionString, env.HAIL_DATABASE_URL);
    assert.equal(log.at(-1), "close");

    const second = await capture(["migrate", "--schema", "hail_a"], { env, connectDb, migrations });
    assert.equal(second.out, "migrations: 0 applied, 2 already in place\n");
    assert.equal(seen[1]?.schema, "hail_a");
  });

  it("exits 1 without the connection string when the variable is not set", async () => {
    const result = await capture(["migrate"]);
    assert.equal(result.code, EXIT_FAILURE);
    assert.equal(result.err, "hail: HAIL_DATABASE_URL is not set\n");
  });

  it("reports a failure by error class and SQLSTATE, never the message or the URL", async () => {
    const log: string[] = [];
    const result = await capture(["migrate"], {
      env,
      migrations,
      connectDb: () => fakeDb(new Map(), log, "CREATE TABLE a ()"),
    });
    assert.equal(result.code, EXIT_FAILURE);
    assert.equal(result.err, "hail: migrate failed (Error 42601)\n");
    assert.ok(!(result.out + result.err).includes("hunter2"));
    assert.equal(log.at(-1), "close", "the pool is closed after a failure too");
  });

  it("refuses, with the file names, when an applied migration was edited or the database is ahead", async () => {
    const recorded = new Map<string, string>();
    const connectDb = (): Db => fakeDb(recorded, []);
    await capture(["migrate"], { env, connectDb, migrations });

    const edited = [
      { name: "001_a.sql", sql: "CREATE TABLE a (id int)" },
      migrations[0] as Migration,
    ];
    const changed = await capture(["migrate"], { env, connectDb, migrations: edited });
    assert.equal(changed.code, EXIT_FAILURE);
    assert.match(changed.err, /applied migrations differ from the shipped files: 001_a\.sql/u);
    assert.match(changed.err, /never edit an applied migration/u);

    const ahead = await capture(["migrate"], {
      env,
      connectDb,
      migrations: [edited[1] as Migration],
    });
    assert.equal(ahead.code, EXIT_FAILURE);
    assert.match(ahead.err, /the database has migrations this build does not know: 001_a\.sql/u);
    assert.match(ahead.err, /newer build/u);
  });
});
