import assert from "node:assert/strict";
import { test } from "node:test";

import type { CodeHost, RepoFile } from "../../../src/forge/types.js";
import { createPlanFileReader } from "../../../src/pipeline/build/planFiles.js";

const repo = { forgeId: "github", slug: "octo-org/widgets" };
const commit = "a".repeat(40);

test("reads plan files at the commit, and nothing outside the repository", async () => {
  const asked: string[] = [];
  const files: Record<string, RepoFile> = {
    "src/a.ts": { kind: "text", text: "const a = 1;\n", bytes: 13 },
    "logo.png": { kind: "not-text" },
    "big.json": { kind: "too-large", bytes: 9_000_000 },
  };
  const host = {
    repo: {
      fileAt: (_: unknown, path: string, at: string) => {
        asked.push(path);
        assert.equal(at, commit);
        if (path === "broken") return Promise.reject(new Error("unavailable"));
        return Promise.resolve(files[path] ?? null);
      },
    },
  } as unknown as Pick<CodeHost, "repo">;
  const reader = createPlanFileReader(host, repo, commit);
  const read = (path: string) => reader.read(path);
  assert.deepEqual(await read("src/a.ts"), {
    ...{ path: "src/a.ts", kind: "text", text: "const a = 1;\n", confined: true },
  });
  assert.equal((await read("src/new.ts")).kind, "absent");
  assert.equal((await read("logo.png")).kind, "unreadable");
  assert.equal((await read("big.json")).kind, "unreadable");
  await assert.rejects(read("broken"), /unavailable/u);
  const before = asked.length;
  for (const path of ["../x", "/etc/hosts", "a/../b", ".GIT/config", "a\\b", "", "a//b"]) {
    const found = await read(path);
    assert.deepEqual([found.kind, found.confined], ["unreadable", false], path);
  }
  assert.equal(asked.length, before);
  const none = createPlanFileReader({ repo: {} } as Pick<CodeHost, "repo">, repo, commit);
  assert.equal((await none.read("src/a.ts")).kind, "unreadable");
});
