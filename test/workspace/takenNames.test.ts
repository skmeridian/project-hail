import assert from "node:assert/strict";
import { after, before, describe, it, test } from "node:test";

import { leadingNumber, readTakenNames, takenNames } from "../../src/workspace/takenNames.js";
import type { TakenName } from "../../src/workspace/takenNames.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { makeOrigin, makeTempRoot } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig } from "./support/rig.js";

test("a number is two digits or more at the start of a name, and no date", () => {
  const cases: [string, string | null][] = [
    ["migrations/0470_a.sql", "0470"],
    ["12-setup.md", "12"],
    ["20260120103000_init.sql", "20260120103000"],
    ["1_first.sql", null],
    ["0470/readme.md", null],
    ["notes/2026-01-20-plan.md", null],
    ["notes/2026-01.md", null],
    ["src/v2.ts", null],
  ];
  for (const [file, number] of cases) assert.equal(leadingNumber(file), number, file);
});

test("a clash is the same number in the same folder, or the same path", () => {
  const base = ["m/0469_x.sql", "m/0470_b.sql", "m/readme.md"];
  const taken = (added: string[], deleted: string[] = [], onBase = base): TakenName[] =>
    takenNames(added, deleted, onBase);
  assert.deepEqual(taken(["m/0470_a.sql"]), [{ path: "m/0470_a.sql", takenBy: "m/0470_b.sql" }]);
  assert.deepEqual(taken(["m/readme.md"]), [{ path: "m/readme.md", takenBy: "m/readme.md" }]);
  assert.deepEqual(taken(["m/0471_a.sql", "other/0470_a.sql", "m/470_a.sql"]), []);
  assert.deepEqual(taken(["m/0470_a.sql"], ["m/0470_b.sql"]), [], "renamed by the pull request");
});

test("a folder whose files share numbers as a rule has no numbers to take", () => {
  const pairs = ["01", "02", "03"].flatMap((n) => [`m/${n}.up.sql`, `m/${n}.down.sql`]);
  assert.deepEqual(takenNames(["m/03.check.sql"], [], pairs), []);
  // One slip of the past does not switch the check off.
  const slip = ["m/01_a.sql", "m/01_b.sql", "m/02.sql", "m/03.sql", "m/04.sql"];
  assert.equal(takenNames(["m/04_new.sql"], [], slip).length, 1);
});

describe("readTakenNames", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    await origin.commit("main", { "m/0469_x.sql": "x\n", "10-top.md": "x\n" }, "seed");
    rig = await makeHostRig(root, origin, "names");
  });
  after(async () => {
    assert.deepEqual(rig.tracker.active(), []);
    await root.dispose();
  });

  it("sees what the base got after the two parted, with no file changed on both sides", async () => {
    await origin.branch("topic", "main");
    const own = { "m/0470_a.sql": "a\n", "11-own.md": "a\n", "m/0469_x.sql": "changed\n" };
    const head = await origin.commit("topic", own, "work");
    const lease = await rig.checkout("topic", head);
    try {
      const read = async (): Promise<TakenName[]> => {
        const auth = { url: origin.url };
        const tip = await rig.host.baseTip(lease.workspace, "main", auth);
        return readTakenNames(root.git, lease.workspace, tip);
      };
      assert.deepEqual(await read(), []);
      await origin.commit("main", { "m/0470_b.sql": "b\n", "11-base.md": "b\n" }, "the base moves");
      assert.deepEqual(await read(), [
        { path: "11-own.md", takenBy: "11-base.md" },
        { path: "m/0470_a.sql", takenBy: "m/0470_b.sql" },
      ]);
    } finally {
      await lease.release();
    }
  });
});
