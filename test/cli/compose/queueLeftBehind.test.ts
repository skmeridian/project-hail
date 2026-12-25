import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { leftBehind, warnLeftBehind } from "../../../src/cli/compose/queueLeftBehind.js";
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
      { repo: "octo-org/gone", prs: [6] },
      { repo: "octo-org/off", prs: [5, 11] },
    ]);
  });

  it("leaves out a repository another instance serves", () => {
    const followed = [entry("gone", 6, "77"), entry("off", 5, "78"), entry("other", 7, "79")];
    const held = ["https://forge.example#id:77", "https://forge.example#id:78"];
    assert.deepEqual(leftBehind(config, followed, held), [{ repo: "octo-org/other", prs: [7] }]);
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
      /A person must take them out.*shadow first/u,
    );
    await warnLeftBehind(db, config, "one", log);
    assert.deepEqual(log.names(), [
      "merge.queue_left_behind.warn",
      "merge.queue_left_behind.unreadable",
    ]);
  });
});
