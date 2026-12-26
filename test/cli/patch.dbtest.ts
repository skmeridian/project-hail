import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { PATCH_LIST_LIMIT } from "../../src/cli/commands/patch.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from "../../src/cli/run.js";
import { sha256Hex } from "../../src/core/artifacts.js";
import { connectDb } from "../../src/core/db.js";
import { createNewFile } from "../../src/util/newFile.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { useTempRoot } from "../util/fsRemove.support.js";
import { testContext } from "./support.js";

const FIRST = "00000000-0000-4000-8000-000000000001";
const SECOND = "00000000-0000-4000-8000-000000000002";
// Carriage returns and a byte that is not text: a patch is bytes, not a string.
const patchOf = (added: string) =>
  new TextEncoder().encode(
    `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\r\n+${added}\r\n`,
  );
const PATCH = new Uint8Array([...patchOf("new"), 0xff]);

describe("hail patch against Postgres and real files", () => {
  const temp = useTempRoot("patch-cli");
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE preserved_work");
  });

  const hail = async (...argv: string[]) => {
    const { context, out, err } = testContext({
      env: { HAIL_DATABASE_URL: testDatabaseUrl() },
      connectDb,
      createFile: createNewFile,
    });
    const code = await runCli(["patch", ...argv, "--schema", scratch.schema], context);
    return { code, out: out(), err: err() };
  };
  const stored = async () =>
    (await scratch.db.query("SELECT * FROM preserved_work ORDER BY id")).rows;
  const keep = (
    id: string,
    threadKey: string,
    day: number,
    patch = PATCH,
    sha256 = sha256Hex(patch),
  ) =>
    scratch.db.query(
      `INSERT INTO preserved_work (id, thread_key, head_sha, base_sha, run_id, bytes, sha256, patch, created_at)
       VALUES ($1, $2, $3, $3, $1, $4, $5, $6, make_date(2026, 1, $7))`,
      [id, threadKey, "c".repeat(40), patch.byteLength, sha256, patch, day],
    );

  it("lists what is stored, newest first, one pull request on request", async () => {
    assert.deepEqual(await hail("list"), { code: EXIT_OK, out: "no patch is stored\n", err: "" });
    await keep(FIRST, "octo-org/widgets#7", 1);
    await keep(SECOND, "octo-org/gadgets#8\u001b[31m", 2);
    const lines = (await hail("list")).out.trimEnd().split("\n");
    assert.deepEqual(
      lines.map((line) => line.slice(0, FIRST.length)),
      [SECOND, FIRST],
    );
    assert.ok(!lines.join("").includes("\u001b"), "no control character reaches the terminal");
    assert.match(
      lines[1] ?? "",
      /octo-org\/widgets#7 {2}2026-01-01T\S+ {2}\d+ bytes {2}base c{40}$/u,
    );
    const one = await hail("list", "--thread", "octo-org/widgets#7");
    assert.equal(one.out.trimEnd(), lines[1]);
  });

  it("says of a settled conflict that it is to read, in the list and in the export", async () => {
    const dir = await temp.dir("settled");
    await keep(FIRST, "octo-org/widgets#7", 1);
    await scratch.db.query("UPDATE preserved_work SET run_id = 'conflict:job-1:one'");
    assert.match((await hail("list")).out, /base c{40} {2}settled conflict\n$/u);
    const { out } = await hail("export", FIRST, "--dir", dir);
    assert.match(out, /How an agent settled a conflict .* applies to no commit/u);
    assert.doesNotMatch(out, /before you apply it/u);
    await fs.rm(dir, { recursive: true });
  });

  it("says when there are more than it shows", async () => {
    for (let n = 0; n <= PATCH_LIST_LIMIT; n += 1)
      await keep(`p-${String(n)}`, "octo-org/widgets#7", 1);
    const lines = (await hail("list")).out.trimEnd().split("\n");
    assert.equal(lines.length, PATCH_LIST_LIMIT + 1);
    assert.match(lines.at(-1) ?? "", /only the newest 100 are shown/u);
  });

  it("exports the exact bytes under a name made from the id, once, and changes no row", async () => {
    const dir = await temp.dir("out");
    await keep(FIRST, "../../octo-org/widgets#7", 1);
    const rows = await stored();
    const target = path.join(dir, `hail-patch-${FIRST}.patch`);

    const { code, out } = await hail("export", FIRST, "--dir", dir);
    assert.equal(code, EXIT_OK);
    assert.ok(out.startsWith(`wrote ${target}\n`), out);
    assert.match(out, /nobody has reviewed it/u);
    assert.deepEqual(await fs.readdir(dir), [path.basename(target)]);
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), PATCH);

    await fs.writeFile(target, "edited by the operator");
    const again = await hail("export", FIRST, "--dir", dir);
    assert.equal(again.code, EXIT_FAILURE);
    assert.match(again.err, /exists already and was not changed/u);
    assert.equal(await fs.readFile(target, "utf8"), "edited by the operator");
    assert.deepEqual(await stored(), rows);
    await fs.rm(dir, { recursive: true });
  });

  it("says what the secret scan of a push finds, never the value, and when it could not see all", async () => {
    const dir = await temp.dir("scan");
    // Joined here, so that this file holds nothing that looks like a key.
    const secret = `AKIA${"Q7RT2WXY".repeat(2)}`;
    const cases: [typeof PATCH, RegExp][] = [
      [patchOf("new"), /The secret scan found nothing/u],
      [patchOf(`const key = "${secret}";`), /WARNING: possible secrets[^\n]*\n {4}a\.ts:1 \[/u],
      [
        new TextEncoder().encode("diff --git a/x.png b/x.png\nGIT binary patch\n"),
        /WARNING: not all of it could be scanned/u,
      ],
    ];
    for (const [at, [patch, expected]] of cases.entries()) {
      await keep(`p-${String(at)}`, "octo-org/widgets#7", 1, patch);
      const { code, out } = await hail("export", `p-${String(at)}`, "--dir", dir);
      assert.equal(code, EXIT_OK);
      assert.match(out, expected);
      assert.ok(!out.includes(secret));
      if (at > 0) assert.doesNotMatch(out, /found nothing/u);
    }
    await fs.rm(dir, { recursive: true });
  });

  it("writes nothing for a damaged patch, an unknown id, a path as an id or a missing directory", async () => {
    const dir = await temp.dir("none");
    await keep(FIRST, "octo-org/widgets#7", 1, PATCH, "0".repeat(64));
    await keep(SECOND, "octo-org/widgets#7", 2);
    const damaged = await hail("export", FIRST, "--dir", dir);
    assert.deepEqual([damaged.code, /is damaged/u.test(damaged.err)], [EXIT_FAILURE, true]);
    const unknown = await hail("export", "none-such", "--dir", dir);
    assert.deepEqual([unknown.code, /no patch none-such/u.test(unknown.err)], [EXIT_FAILURE, true]);
    for (const id of ["../escape", "a/b", "a\\b", ".", "C:x"]) {
      assert.equal((await hail("export", id, "--dir", dir)).code, EXIT_USAGE, id);
    }
    const missing = await hail("export", SECOND, "--dir", path.join(dir, "missing"));
    assert.deepEqual(
      [missing.code, /could not be written/u.test(missing.err)],
      [EXIT_FAILURE, true],
    );
    assert.deepEqual(await fs.readdir(dir), []);
    await fs.rm(dir, { recursive: true });
  });
});
