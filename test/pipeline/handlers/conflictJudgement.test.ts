import assert from "node:assert/strict";
import { test } from "node:test";

import { beyondAnAgent, judgeSettled } from "../../../src/pipeline/handlers/conflictJudgement.js";
import type { LaidOutConflict } from "../../../src/pipeline/handlers/syncPorts.js";

const HEAD = "f".repeat(40);
const TEXT = { path: "src/a.ts", text: "both sides\n" };
const settings = {
  regenerates: true,
  isProtected: (path: string): boolean => path.startsWith("protected/"),
};
const conflict = (changed: Partial<LaidOutConflict>): LaidOutConflict => ({
  ...{ files: [TEXT], lockfiles: [], account: [] },
  ...changed,
});

test("says before a run which conflicts no agent may or can settle", async (t) => {
  const cases: readonly (readonly [string, Partial<LaidOutConflict>, boolean, string | null])[] = [
    ["a text file", {}, true, null],
    ["a text file, and a lockfile that is made again", { lockfiles: ["d.lock"] }, true, null],
    ["a lockfile nobody can make again", { lockfiles: ["d.lock"] }, false, "lockfile"],
    ["a lockfile alone", { files: [], lockfiles: ["d.lock"] }, true, "lockfile"],
    ["not text", { files: [TEXT, { path: "a.bin", text: null }] }, true, "not-text"],
    ["protected", { files: [TEXT, { path: "protected/a", text: "" }] }, true, "conflict-protected"],
    ["a protected lockfile", { lockfiles: ["protected/d.lock"] }, true, "conflict-protected"],
  ];
  for (const [name, changed, regenerates, reason] of cases) {
    await t.test(name, () => {
      const found = beyondAnAgent(conflict(changed), { ...settings, regenerates });
      assert.equal(found?.reason ?? null, reason);
    });
  }
});

test("a file nobody touched counts only with the stated choice to keep it", async (t) => {
  const a = "src/a.ts";
  const b = "src/b.ts";
  const keep = (path: string) => ({ path, choice: "keep" as const });
  const drop = (path: string) => ({ path, choice: "delete" as const });
  for (const [name, untouched, choices, accepted] of [
    ["every file was changed", [], [], true],
    ["kept", [a], [keep(a)], true],
    ["not named", [a], [], false],
    ["another file named", [a], [keep(b)], false],
    ["one of two named", [a, b], [keep(a)], false],
    ["to be deleted, and still there", [a], [drop(a)], false],
  ] as const) {
    await t.test(name, () => {
      const judged = judgeSettled(
        { resolved: true, choices },
        { kind: "merged", head: HEAD, untouched },
      );
      if (accepted) assert.deepEqual(judged, { head: HEAD });
      else assert.equal("reason" in judged && judged.reason, "undecided");
    });
  }
});

test("believes an agent that did not settle it, whatever the files say", () => {
  const done = { kind: "merged", head: HEAD, untouched: [] } as const;
  const judged = judgeSettled({ resolved: false, choices: [] }, done);
  assert.equal("reason" in judged && judged.reason, "undecided");
});

test("names the first reason of the host and explains every one", () => {
  const reasons = ["markers-left", "outside-conflict"] as const;
  const judged = judgeSettled({ resolved: true, choices: [] }, { kind: "unresolved", reasons });
  assert.ok("reason" in judged);
  assert.equal(judged.reason, "markers-left");
  assert.match(judged.why, /markers in a file\. .*did not conflict/u);
});
