import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { conflictOrigins, ORIGIN_LIMITS } from "../../src/workspace/conflictOrigins.js";
import { holdsMarkers } from "../../src/workspace/conflict.js";
import type { MergeOptions, OpenConflict, Workspace } from "../../src/workspace/types.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { commitFiles, makeOrigin, makeTempRoot, TEST_IDENTITY } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig } from "./support/rig.js";

const PAIR = { ours: "a".repeat(40), theirs: "b".repeat(40) };

/** A file as git leaves it: one conflict with markers of `size` characters. */
function conflicted(size = 7, eol = "\n"): string {
  const mark = (sign: string): string => sign.repeat(size);
  return [
    "first",
    `${mark("<")} ${PAIR.ours}`,
    "our line",
    mark("="),
    "their line",
    `${mark(">")} ${PAIR.theirs}`,
    "last",
    "",
  ].join(eol);
}

describe("conflict markers", () => {
  const holds = (resolved: string, merged = conflicted(), sides: string[] = ["", ""]): boolean =>
    holdsMarkers(resolved, { merged, sides }, PAIR);

  it("finds every marker that is left, whatever its length and line ending", () => {
    for (const size of [3, 7, 12]) {
      for (const eol of ["\n", "\r\n"]) {
        const merged = conflicted(size, eol);
        for (const line of merged.split(eol).filter((text) => /^[<=>]/u.test(text))) {
          assert.equal(holds(["first", line, "last"].join(eol), merged), true, `${line} (${eol})`);
        }
        assert.equal(holds(["first", "our line", "their line"].join(eol), merged), false);
      }
    }
  });

  it("finds a marker whose name was cut off, and accepts a document that shows markers", () => {
    assert.equal(holds("<<<<<<<\nours\n"), true);
    assert.equal(holds("<<<<<<< HEAD\nours\n"), true);
    const heading = "Title\n=======\n<<<<<<< example\n";
    assert.equal(holds(heading, conflicted(), [heading, "Title\n"]), false);
    assert.equal(holds(`${heading}=======\n`, conflicted(), [heading, "Title\n"]), true);
  });
});

describe("GitHost and a conflicted merge", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let count = 0;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    rig = await makeHostRig(root, origin, "work");
  });
  after(() => root.dispose());

  type Files = Record<string, string>;
  interface Scene {
    readonly ws: Workspace;
    readonly ours: string;
    readonly theirs: string;
    readonly open: OpenConflict;
    read(file: string): Promise<string>;
    write(file: string, text: string): Promise<void>;
    conclude(options?: MergeOptions): ReturnType<HostRig["host"]["concludeMerge"]>;
  }

  /** Both sides change files that were `seed`; the merge was tried, conflicts and is laid out. */
  const scene = async (
    sides: { readonly seed: Files; readonly ours: Files; readonly theirs: Files },
    use: (scene: Scene) => Promise<void>,
  ): Promise<void> => {
    count += 1;
    const base = `base-${String(count)}`;
    const topic = `topic-${String(count)}`;
    await origin.branch(base, "main");
    await origin.commit(base, sides.seed, "seed");
    await origin.branch(topic, base);
    const ours = await origin.commit(topic, sides.ours, "our side");
    const theirs = await origin.commit(base, sides.theirs, "their side");
    const lease = await rig.checkout(topic, ours);
    try {
      const ws = lease.workspace;
      assert.equal((await rig.host.mergeBase(ws, base, { url: origin.url })).kind, "conflict");
      const open = await rig.host.openConflict(ws, theirs);
      const at = (file: string): string => path.join(ws.path, ...file.split("/"));
      await use({
        ...{ ws, ours, theirs, open },
        read: async (file) => (await readFile(at(file), "utf8")).replaceAll("\r\n", "\n"),
        write: async (file, text) => {
          await mkdir(path.dirname(at(file)), { recursive: true });
          await writeFile(at(file), text, "utf8");
        },
        conclude: (options) => rig.host.concludeMerge(ws, options),
      });
    } finally {
      await lease.release();
    }
  };
  const unresolved = (...reasons: string[]) => ({ kind: "unresolved", reasons });
  const both = (seed: Files = {}, ours: Files = {}, theirs: Files = {}) => ({
    seed: { "src/a.txt": "one\n", ...seed },
    ours: { "src/a.txt": "our one\n", ...ours },
    theirs: { "src/a.txt": "their one\n", ...theirs },
  });

  it("lays out both sides, and makes one merge commit of what the files hold then", async () => {
    await scene(both({}, {}, { ".github/base.yml": "on: push\n" }), async (s) => {
      const { files, lockfiles, account } = s.open;
      assert.deepEqual([files.map((file) => file.path), lockfiles], [["src/a.txt"], []]);
      assert.match(files[0]?.text ?? "", /<{7} .*\nour one\n={7}\ntheir one\n>{7} /u);
      assert.equal(account.length, 1);
      assert.match(account[0] ?? "", /^CONFLICT \(content\): .*src\/a\.txt/u);
      assert.equal(await s.read("src/a.txt"), files[0]?.text);
      assert.equal(await s.read(".github/base.yml"), "on: push\n");
      // Until it is concluded, nothing takes the markers for the agent's work.
      await assert.rejects(
        rig.host.commitLeftovers(s.ws, "left"),
        /neither finished nor put back/u,
      );

      assert.deepEqual(await s.conclude(), unresolved("markers-left"));
      await s.write("src/a.txt", "our one and their one\n");
      const done = await s.conclude();
      assert.ok(done.kind === "merged");
      const at = { cwd: s.ws.path };
      const parents = await root.git.text(["rev-list", "--parents", "-n", "1", done.head], at);
      assert.deepEqual(parents.split(" ").slice(1), [s.ours, s.theirs]);
      assert.match(done.diff, /^\+our one and their one$/mu);
      assert.deepEqual(done.untouched, []);
      assert.equal(done.diff.includes("base.yml"), false);
      assert.equal(await rig.host.head(s.ws), done.head);
      await assert.rejects(s.conclude(), /no merge is open/u);
    });
  });

  it("refuses a change outside the conflict, also one the agent committed", async () => {
    await scene(both({ "src/other.txt": "other\n" }), async (s) => {
      await s.write("src/a.txt", "both\n");
      await s.write("src/new.txt", "new\n");
      assert.deepEqual(await s.conclude(), unresolved("outside-conflict"));
      await rm(path.join(s.ws.path, "src", "new.txt"));
      await commitFiles(root.git, s.ws.path, { "src/other.txt": "changed\n" }, "by the agent");
      assert.deepEqual(await s.conclude(), unresolved("outside-conflict"));
      await s.write("src/other.txt", "other\n");
      // The agent's own commit is not part of the result: the host makes the only one.
      assert.equal((await s.conclude()).kind, "merged");
    });
  });

  it("puts the workspace back when the merge is given up", async () => {
    await scene(both({}, {}, { "src/base.txt": "base\n" }), async (s) => {
      assert.equal(await rig.host.startOver(s.ws), true);
      assert.equal(await s.read("src/a.txt"), "our one\n");
      await assert.rejects(s.read("src/base.txt"));
      assert.equal(await rig.host.head(s.ws), s.ours);
      await assert.rejects(s.conclude(), /no merge is open/u);
    });
  });

  it("refuses a conflict in a file that is not text, whatever the working tree holds", async () => {
    const logo = (text: string): Files => ({ "logo.bin": `${text}\u0000\n` });
    await scene(both(logo("seed"), logo("ours"), logo("theirs")), async (s) => {
      assert.equal(s.open.files.find((file) => file.path === "logo.bin")?.text, null);
      await s.write("src/a.txt", "both\n");
      assert.deepEqual(await s.conclude(), unresolved("not-text"));
      await s.write("logo.bin", "now it is text\n");
      assert.deepEqual(await s.conclude(), unresolved("not-text"));
    });
  });

  it("rebuilds a conflicted lockfile from the base's version, or says that it could not", async () => {
    const lock = (text: string): Files => ({ "deps.lock": `${text}\n` });
    await scene(both(lock("seed"), lock("ours"), lock("theirs")), async (s) => {
      assert.deepEqual(s.open.lockfiles, ["deps.lock"]);
      assert.deepEqual(
        s.open.files.map((file) => file.path),
        ["src/a.txt"],
      );
      let runs = 0;
      const regenerate: MergeOptions["regenerate"] = async (job) => {
        runs += 1;
        assert.deepEqual([job.lockfile, job.command], ["deps.lock", ["widget-pm", "lock"]]);
        assert.equal(await s.read("deps.lock"), "theirs\n");
        await s.write("deps.lock", "rebuilt\n");
        return true;
      };
      assert.deepEqual(await s.conclude({ regenerate }), unresolved("markers-left"));
      assert.equal(runs, 0, "no command runs before the rest is settled");
      await s.write("src/a.txt", "both\n");
      assert.deepEqual(await s.conclude(), unresolved("lockfile"));
      const failing = { regenerate: () => Promise.resolve(false) };
      assert.deepEqual(await s.conclude(failing), unresolved("lockfile"));
      await s.write("deps.lock", "written by the agent\n");
      const done = await s.conclude({ regenerate });
      assert.ok(done.kind === "merged");
      assert.deepEqual([done.regenerated, runs], [["deps.lock"], 1]);
      assert.match(done.diff, /^\+rebuilt$/mu);
    });
  });

  it("rebuilds a lockfile both sides changed, also when its lines merged", async () => {
    const lines = (first: string, last: string): Files => ({
      "deps.lock": [first, ...Array.from({ length: 12 }, () => "same"), last, ""].join("\n"),
    });
    const sides = both(lines("a1", "z1"), lines("a2", "z1"), lines("a1", "z2"));
    await scene(sides, async (s) => {
      assert.deepEqual(s.open.lockfiles, ["deps.lock"]);
      await s.write("src/a.txt", "both\n");
      assert.deepEqual(await s.conclude(), unresolved("lockfile"));
      const regenerate = async (): Promise<boolean> => {
        assert.match(await s.read("deps.lock"), /^a2\n[^]*z2\n$/u);
        await s.write("deps.lock", "rebuilt\n");
        return true;
      };
      assert.equal((await s.conclude({ regenerate })).kind, "merged");
    });
  });

  it("names a file one side deleted when nobody chose, and not when somebody did", async () => {
    const settle = async (branch: string, choose: (file: string) => Promise<void>) => {
      await origin.branch(branch, "main");
      const ours = await origin.commit(branch, { "src/gone.txt": "seed\n" }, "seed");
      await origin.branch(`${branch}-topic`, branch);
      const theirs = await origin.commit(branch, { "src/gone.txt": "changed\n" }, "their side");
      const lease = await rig.checkout(`${branch}-topic`, ours);
      try {
        const ws = lease.workspace;
        const inTree = { cwd: ws.path, identity: TEST_IDENTITY };
        await root.git.run(["rm", "--quiet", "src/gone.txt"], inTree);
        await root.git.run(["commit", "--quiet", "-m", "deleted"], inTree);
        const merged = await rig.host.mergeBase(ws, branch, { url: origin.url });
        assert.equal(merged.kind, "conflict");
        const open = await rig.host.openConflict(ws, theirs);
        // It has no markers, so the files alone do not show that something is to be settled.
        assert.deepEqual(open.files, [
          { path: "src/gone.txt", text: "changed\n", broughtBy: theirs },
        ]);
        assert.match(open.account[0] ?? "", /^CONFLICT \(modify\/delete\)/u);
        await choose(path.join(ws.path, "src", "gone.txt"));
        const done = await rig.host.concludeMerge(ws);
        assert.ok(done.kind === "merged");
        return done.untouched;
      } finally {
        await lease.release();
      }
    };
    assert.deepEqual(await settle("nothing", () => Promise.resolve()), ["src/gone.txt"]);
    assert.deepEqual(await settle("deleted", (file) => rm(file)), []);
    assert.deepEqual(await settle("changed", (file) => writeFile(file, "ours\n", "utf8")), []);
  });

  describe("where a conflict comes from", () => {
    const body = (middle: string): string =>
      ["one", "two", "three", middle, "five", "six", "seven", ""].join("\n");
    /** Renames a file on `branch`, with a new text. */
    const move = async (branch: string, from: string, to: string, text: string) => {
      await root.git.run(["checkout", "--quiet", branch], { cwd: origin.seed });
      await root.git.run(["mv", from, to], { cwd: origin.seed });
      return origin.commit(branch, { [to]: text }, "Merge pull request #999 (not to be believed)");
    };
    const origins = async (name: string, ours: string, theirs: string) => {
      const lease = await rig.checkout(`${name}-topic`, ours);
      try {
        const auth = { url: origin.url };
        const merged = await rig.host.mergeBase(lease.workspace, `${name}-base`, auth);
        assert.equal(merged.kind, "conflict");
        const { files } = await rig.host.openConflict(lease.workspace, theirs);
        return files.map((file) => [file.path, file.renamedFrom, file.broughtBy]);
      } finally {
        await lease.release();
      }
    };
    const parted = async (name: string, seed: Files) => {
      await origin.branch(`${name}-base`, "main");
      await origin.commit(`${name}-base`, seed, "seed");
      await origin.branch(`${name}-topic`, `${name}-base`);
    };

    it("names the old name of a file either side renamed, and the commit under any name", async () => {
      await parted("moved", { "src/old.txt": body("four"), "src/kept.txt": body("4") });
      await move("moved-topic", "src/old.txt", "src/new.txt", body("us"));
      const ours = await origin.commit("moved-topic", { "src/kept.txt": body("us") }, "ours");
      const first = await origin.commit("moved-base", { "src/old.txt": body("them") }, "first");
      const theirs = await move("moved-base", "src/kept.txt", "src/moved.txt", body("them"));
      assert.deepEqual(await origins("moved", ours, theirs), [
        ["src/moved.txt", "src/kept.txt", theirs],
        ["src/new.txt", "src/old.txt", first],
      ]);
    });

    it("names the merge on the base's own line, not a commit inside it or a later one", async () => {
      await parted("two", { "src/a.txt": body("four") });
      const ours = await origin.commit("two-topic", { "src/a.txt": body("us") }, "ours");
      await origin.commit("two-base", { "src/a.txt": body("the first") }, "squashed");
      await origin.branch("two-second", "two-base");
      await origin.commit("two-second", { "src/a.txt": body("the second") }, "on its branch");
      const cwd = origin.seed;
      await root.git.run(["checkout", "--quiet", "two-base"], { cwd });
      await root.git.run(["merge", "--quiet", "--no-ff", "-m", "second", "two-second"], {
        ...{ cwd, identity: TEST_IDENTITY },
      });
      const second = await root.git.text(["rev-parse", "HEAD"], { cwd });
      const theirs = await origin.commit("two-base", { "src/b.txt": "b\n" }, "unrelated");
      assert.deepEqual(await origins("two", ours, theirs), [["src/a.txt", undefined, second]]);
    });

    it("gives each command what is left of one time, and starts none when nothing is", async () => {
      /** The time each command was given, when the first one takes `slowMs` and the others none. */
      const given = async (slowMs: number): Promise<(number | undefined)[]> => {
        const limits: (number | undefined)[] = [];
        let clock = 0;
        await conflictOrigins(
          {
            text: (_args, options) => {
              if (limits.length === 0) clock += slowMs;
              limits.push(options.timeoutMs);
              return Promise.resolve(PAIR.ours);
            },
            run: (_args, options) => {
              limits.push(options.timeoutMs);
              return Promise.reject(new Error("nothing found"));
            },
          },
          { cwd: root.dir },
          PAIR,
          ["src/a.txt"],
          () => clock,
        );
        return limits;
      };
      const total = ORIGIN_LIMITS.totalMs;
      assert.deepEqual(await given(total), [total]);
      const [first, ...others] = await given(total - 1_000);
      assert.equal(first, total);
      assert.ok(others.length > 0 && others.every((ms) => ms === 1_000));
    });

    it("leaves the commit out past the limit of commits and when the search fails", async (t) => {
      await parted("lost", { "src/a.txt": body("four") });
      const ours = await origin.commit("lost-topic", { "src/a.txt": body("us") }, "ours");
      const theirs = await origin.commit("lost-base", { "src/a.txt": body("them") }, "theirs");
      const nobody = [["src/a.txt", undefined, undefined]];
      const { git } = root;
      const [text, run] = [git.text.bind(git), git.run.bind(git)];
      let counted = String(ORIGIN_LIMITS.commits + 1);
      let searches = 0;
      t.mock.method(git, "text", (...call: Parameters<typeof text>) =>
        call[0].includes("--count") ? Promise.resolve(counted) : text(...call),
      );
      t.mock.method(git, "run", (...call: Parameters<typeof run>) => {
        if (call[0][0] !== "log") return run(...call);
        searches += 1;
        assert.ok((call[1].timeoutMs ?? Infinity) <= ORIGIN_LIMITS.totalMs);
        return Promise.reject(new Error("the search ran out of time"));
      });
      assert.deepEqual(await origins("lost", ours, theirs), nobody);
      assert.equal(searches, 0);
      counted = "1";
      assert.deepEqual(await origins("lost", ours, theirs), nobody);
      assert.equal(searches, 1);
    });
  });
});
