import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  leftBehind,
  leftBehindWatch,
  warnLeftBehind,
} from "../../../src/cli/compose/queueLeftBehind.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { Queryable } from "../../../src/core/db.js";
import { minimal } from "../../config/fixtures.js";
import { MemoryLogger } from "../../fakes/logger.js";

const config = parseConfig(
  minimal({
    routing: {
      instance_id: "one",
      owned_repos: ["octo-org/live", "octo-org/shadow", "octo-org/off"],
    },
    repos: {
      "octo-org/live": {},
      "octo-org/shadow": { mode: "shadow" },
      "octo-org/off": { mode: "off" },
      "octo-org/elsewhere": { mode: "off" },
    },
  }),
);
const entry = (repo: string, pr: number, repoId: string | null = null) => ({
  threadKey: `octo-org/${repo}#${String(pr)}`,
  repoId,
});

describe("entries left behind in a merge queue", () => {
  it("names those of a repository that is off or not listed, sorted, and no others", () => {
    const followed = [
      entry("live", 1),
      entry("shadow", 2),
      entry("elsewhere", 3),
      entry("off", 11),
      entry("off", 5),
      entry("off", 5),
      entry("gone", 6),
    ];
    assert.deepEqual(leftBehind(config, followed, []), [
      { repo: "octo-org/gone", forgeId: "main", prs: [6], threadKeys: ["octo-org/gone#6"] },
      {
        ...{ repo: "octo-org/off", forgeId: "main", prs: [5, 11] },
        threadKeys: ["octo-org/off#11", "octo-org/off#5"],
      },
    ]);
  });

  it("leaves out a repository another instance serves", () => {
    const followed = [entry("gone", 6, "77"), entry("off", 5, "78"), entry("other", 7, "79")];
    const held = ["https://forge.example#id:77", "https://forge.example#id:78"];
    const [found, ...others] = leftBehind(config, followed, held);
    assert.deepEqual([found?.repo, found?.prs, others], ["octo-org/other", [7], []]);
  });

  it("logs one warning per repository, and a failed read stops nothing", async () => {
    const log = new MemoryLogger();
    const answers = [[{ thread_key: "octo-org/off#5", repo_id: null }], []];
    const query = () => {
      const rows = answers.shift();
      if (rows === undefined) return Promise.reject(new Error("connection refused"));
      return Promise.resolve({ rows, rowCount: rows.length });
    };
    const db = { query } as unknown as Queryable;
    await warnLeftBehind(db, config, "one", log);
    const [warning] = log.events;
    assert.equal(warning?.fields?.["repo"], "octo-org/off");
    assert.equal(warning.fields["prs"], "5");
    assert.match(
      JSON.stringify(warning.fields["todo"]),
      /A person must take them out.*while a worker runs/u,
    );
    await warnLeftBehind(db, config, "one", log);
    assert.deepEqual(log.names(), [
      "merge.queue_left_behind.warn",
      "merge.queue_left_behind.unreadable",
    ]);
  });

  it("are taken out by a running worker when a repository goes: it says so once, until it is served again", async () => {
    const log = new MemoryLogger();
    let reads = 0;
    let broken = false;
    const woken: unknown[] = [];
    const query = (text: string, params: readonly unknown[]) => {
      if (text.startsWith("UPDATE job")) {
        woken.push(params[1]);
        return Promise.resolve({ rows: [], rowCount: 1 });
      }
      reads += 1;
      if (broken) return Promise.reject(new Error("connection refused"));
      const rows = text.includes("FROM effect")
        ? [
            { thread_key: "octo-org/one#5", repo_id: null },
            { thread_key: "octo-org/two#6", repo_id: null },
          ]
        : [];
      return Promise.resolve({ rows, rowCount: rows.length });
    };
    const watch = leftBehindWatch({ query } as unknown as Queryable, "one", log);
    const at = (one: string, two: string) =>
      parseConfig(
        minimal({
          routing: { instance_id: "one" },
          repos: { "octo-org/one": { mode: one }, "octo-org/two": { mode: two } },
        }),
      );
    const said = async (one: string, two: string) => {
      const from = log.events.length;
      await watch(at(one, two));
      return log.events.slice(from).map(({ name, fields }) => fields?.["repo"] ?? name);
    };
    assert.deepEqual(await said("live", "live"), [], "at start");
    const atStart = reads;
    assert.deepEqual(await said("shadow", "live"), [], "shadow mode still takes them out");
    assert.equal(reads, atStart, "nothing is read while every repository is served");
    broken = true;
    assert.deepEqual(await said("off", "live"), ["merge.queue_left_behind.unreadable"]);
    broken = false;
    assert.deepEqual(await said("off", "live"), ["octo-org/one"], "read again after a failure");
    assert.deepEqual(await said("off", "live"), []);
    assert.deepEqual(await said("off", "off"), ["octo-org/two"], "the first is not repeated");
    assert.deepEqual(await said("live", "off"), []);
    assert.deepEqual(await said("off", "off"), ["octo-org/one"]);
    assert.deepEqual(woken, [["octo-org/one#5"], ["octo-org/two#6"], ["octo-org/one#5"]]);
    assert.ok(!log.names().includes("merge.queue_left_behind.warn"), "no person has to do it");

    const late = new MemoryLogger();
    await leftBehindWatch({ query } as unknown as Queryable, "one", late)(at("off", "live"));
    assert.deepEqual(
      late.names(),
      ["merge.queue_left_behind.warn"],
      "switched off before it began",
    );
    assert.equal(woken.length, 3);
  });
});
