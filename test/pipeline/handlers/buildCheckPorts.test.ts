import assert from "node:assert/strict";
import { it } from "node:test";

import { createBuildCheckPorts } from "../../../src/pipeline/handlers/buildCheckPorts.js";
import type { BuildCheckPortOptions } from "../../../src/pipeline/handlers/buildCheckPorts.js";

it("build check ports hold changed protected paths, pass the changed path surroundings, and fail closed on missing text", async () => {
  const read: string[] = [];
  const checkout: BuildCheckPortOptions["checkout"] = {
    measure: () =>
      Promise.resolve({
        changedLines: 1,
        files: 1,
        excludedLines: 0,
        excludedFiles: 0,
        largestFile: null,
        counted: [],
      }),
    judge: () => Promise.resolve({ kind: "would-push", head: "c".repeat(40), files: 1 }),
    runChecks: () => Promise.resolve({ kind: "none" }),
    proveTests: () => Promise.resolve([]),
    changed: () => Promise.resolve({ paths: ["src/secure.ts"], added: ["src/secure.ts"] }),
    textAt: (file) => {
      read.push(file);
      return Promise.resolve(null);
    },
  };
  const ports = createBuildCheckPorts({
    checkout,
    rules: { labels: [], paths: [], words: ["credential"] },
    approval: null,
    planDigest: "plan-digest",
    planText: "update module",
    protectedPaths: ["src/**"],
    neverDocumentation: ["**/generated/**"],
    maxChangedLines: 100,
    signal: new AbortController().signal,
  });
  const changed = await ports.changed("c".repeat(40));
  assert.deepEqual(changed, { paths: ["src/secure.ts"], added: ["src/secure.ts"] });
  assert.deepEqual(read, []);
  assert.deepEqual(await ports.holds(changed?.paths ?? []), [
    "The protected path src/secure.ts could not be read.",
    "The changed protected path src/secure.ts was not named in the approved plan.",
  ]);
  assert.deepEqual(read, ["src/secure.ts"]);
  assert.deepEqual(await ports.surroundings(["src/secure.ts"]), {
    changedPaths: { ok: true, value: ["src/secure.ts"] },
    dependencyApproval: { ok: true, value: false },
    neverDocumentation: { ok: true, value: ["**/generated/**"] },
    testTampered: { ok: true, value: false },
  });
});
