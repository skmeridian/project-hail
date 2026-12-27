import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { guardWrites } from "../../src/forge/writeGuard.js";
import { conflictOrigins, ORIGIN_LIMITS } from "../../src/workspace/conflictOrigins.js";
import { countRemovedMarkers, holdsMarkers } from "../../src/workspace/conflict.js";
import type { MergeOptions, OpenConflict, Workspace } from "../../src/workspace/types.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { commitFiles, makeOrigin, makeTempRoot, TEST_IDENTITY } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig, rebuildWith } from "./support/rig.js";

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

describe("counting removed markers", () => {
  const count = (result: string, merged = conflicted()) =>
    countRemovedMarkers(merged, result, PAIR);
  const without = (sign: string) =>
    conflicted()
      .split("\n")
      .filter((line) => !line.startsWith(sign))
      .join("\n");

  it("counts each marker that is gone, and none that is still there", () => {
    assert.equal(count("first\nour line\ntheir line\nlast\n"), 3);
    assert.equal(count("first\r\nlast\r\n", conflicted(12, "\r\n")), 3);
    assert.equal(count(conflicted()), 0);
    assert.equal(count(without("<")), 1);
    assert.equal(count("", "no conflict\n=======\n"), 0);
  });

  it("does not take a line of a side for the line between the sides", () => {
    assert.equal(count("", `=======\n${conflicted()}`), 3);
    assert.equal(count(without("=")), 0);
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
  const fakeHost = new FakeCodeHost();
  fakeHost.addRepo("octo-org/widgets");
  const host = guardWrites(fakeHost, () => "live", { log: new MemoryLogger() });
  /** The rules a push of the concluded merge breaks. */
  const broken = async ({ ws, theirs }: Pick<Scene, "ws" | "theirs">): Promise<string[]> => {
    const at = { host, remoteUrl: origin.url, mergedBase: theirs };
    const outcome = await rig.host.checkPush(ws, at);
    if (outcome.kind === "refused") return outcome.violations.map(({ rule }) => rule);
    assert.equal(outcome.kind, "shadowed");
    return [];
  };
  /** Makes the merge commit again in the agent's repository, with an edit in it. */
  const editMerge = async (
    { ws, ours, theirs }: Pick<Scene, "ws" | "ours" | "theirs">,
    edit: () => Promise<void>,
  ): Promise<void> => {
    const inTree = { cwd: ws.path, identity: TEST_IDENTITY };
    await root.git.run(["reset", "--quiet", "--soft", ours], inTree);
    await edit();
    await root.git.run(["add", "--all"], inTree);
    const tree = await root.git.text(["write-tree"], inTree);
    const parents = ["-p", ours, "-p", theirs];
    const edited = await root.git.text(["commit-tree", ...parents, "-m", "edited", tree], inTree);
    await root.git.run(["reset", "--quiet", "--hard", edited], inTree);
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
      const regenerate = rebuildWith(root.git, (before, { lockfile, rule }) => {
        runs += 1;
        assert.deepEqual([lockfile, rule.command], ["deps.lock", ["widget-pm", "lock"]]);
        assert.equal(before, "theirs\n");
        return "rebuilt\n";
      });
      assert.deepEqual(await s.conclude({ regenerate }), unresolved("markers-left"));
      assert.equal(runs, 0, "no command runs before the rest is settled");
      await s.write("src/a.txt", "both\n");
      assert.deepEqual(await s.conclude(), unresolved("lockfile"));
      const failing = { regenerate: () => Promise.resolve(null) };
      assert.deepEqual(await s.conclude(failing), unresolved("lockfile"));
      await s.write("deps.lock", "written by the agent\n");
      const done = await s.conclude({ regenerate });
      assert.ok(done.kind === "merged");
      assert.deepEqual([done.regenerated, runs], [["deps.lock"], 1]);
      assert.match(done.diff, /^\+rebuilt$/mu);
      assert.equal(await s.read("deps.lock"), "rebuilt\n");

      assert.deepEqual(await broken(s), []);
      // Only the very content the host's rebuild left goes through, not the path.
      await editMerge(s, () => s.write("deps.lock", "edited afterwards\n"));
      assert.deepEqual(await broken(s), ["lockfile-without-manifest"]);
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
      const regenerate = rebuildWith(root.git, (before) => {
        assert.match(before, /^a2\n[^]*z2\n$/u);
        return "rebuilt\n";
      });
      assert.equal((await s.conclude({ regenerate })).kind, "merged");
    });
  });

  it("judges a settled conflict like a fix, and lets a test keep both sides", async () => {
    const sides = both(
      { "test/w.txt": "expect 1\n" },
      { "test/w.txt": "expect 1\nexpect 2\n" },
      { "test/w.txt": "expect 1\nexpect 3\n" },
    );
    const settle = async (test: string, source: string): Promise<string[]> => {
      let rules: string[] = [];
      await scene(sides, async (s) => {
        await s.write("test/w.txt", test);
        await s.write("src/a.txt", source);
        assert.equal((await s.conclude()).kind, "merged");
        rules = await broken(s);
      });
      return rules;
    };
    const all = "expect 1\nexpect 2\nexpect 3\n";
    assert.deepEqual(await settle(all, "both\n"), []);
    // Dropping what the base expected needs a person, for two reasons.
    assert.deepEqual(await settle("expect 1\nexpect 2\n", "both\n"), [
      "base-change-lost",
      "test-expectation-changed",
    ]);
    const secret = `pass${"word"} = "${"a1".repeat(12)}"\n`;
    assert.deepEqual(await settle(all, secret), ["secret-literal"]);
  });

  it("lets both sides add tests at the same place, and nothing else", async () => {
    const one = (name: string, value: number): string =>
      `\ntest("${name}", () => {\n  assert.equal(widget(), ${String(value)});\n});\n`;
    const head = `import { widget } from "../src/w.js";\n${one("first", 1)}`;
    const [ours, theirs] = [one("ours", 2), one("theirs", 3)];
    const file = "test/w.test.js";
    const sides = both({ [file]: head }, { [file]: head + ours }, { [file]: head + theirs });
    const settle = async (text: string): Promise<string[]> => {
      let rules: string[] = [];
      await scene(sides, async (s) => {
        await s.write(file, text);
        await s.write("src/a.txt", "both\n");
        assert.equal((await s.conclude()).kind, "merged");
        rules = await broken(s);
      });
      return rules;
    };
    assert.deepEqual(await settle(head + ours + theirs), []);
    const refused = [
      head + ours + one("theirs", 4),
      head + one("ours", 4) + theirs,
      `${head}widget.fake = true;\n${ours}${theirs}`,
    ];
    for (const text of refused) {
      assert.ok((await settle(text)).includes("test-expectation-changed"), text);
    }
  });

  it("lets the lockfile of a merge through that only a lockfile stopped", async () => {
    await origin.branch("locks", "main");
    await origin.commit("locks", { "deps.lock": "seed\n" }, "seed");
    await origin.branch("locks-topic", "locks");
    const ours = await origin.commit("locks-topic", { "deps.lock": "ours\n" }, "our side");
    const theirs = await origin.commit("locks", { "deps.lock": "theirs\n" }, "their side");
    const lease = await rig.checkout("locks-topic", ours);
    try {
      const ws = lease.workspace;
      const regenerate = rebuildWith(root.git, () => "rebuilt\n");
      const merged = await rig.host.mergeBase(ws, "locks", { url: origin.url }, { regenerate });
      assert.equal(merged.kind, "merged");
      assert.deepEqual(await broken({ ws, theirs }), []);
      // The same commit in a checkout that rebuilt nothing is somebody else's lockfile.
      assert.deepEqual(await broken({ ws: { ...ws }, theirs }), ["lockfile-without-manifest"]);
    } finally {
      await lease.release();
    }
  });

  it("does not miss the base's lines in a lockfile the host rebuilt, only in one edited later", async () => {
    const text = (first: string, last: string): string =>
      [first, ...Array.from({ length: 12 }, () => "same"), last, ""].join("\n");
    const lock = (first: string, last: string): Files => ({ "deps.lock": text(first, last) });
    await origin.branch("relock", "main");
    await origin.commit("relock", lock("a1", "z1"), "seed");
    await origin.branch("relock-topic", "relock");
    const ours = await origin.commit("relock-topic", lock("a2", "z1"), "our side");
    const theirs = await origin.commit("relock", lock("a1", "z2"), "their side");
    const lease = await rig.checkout("relock-topic", ours);
    try {
      const ws = lease.workspace;
      const auth = { url: origin.url };
      const write = (lines: string) => writeFile(path.join(ws.path, "deps.lock"), lines, "utf8");
      // The base's own line is not in what the command wrote.
      const regenerate = rebuildWith(root.git, () => text("rebuilt", "z1"));
      const merged = await rig.host.mergeBase(ws, "relock", auth, { regenerate });
      assert.ok(merged.kind === "merged");
      assert.deepEqual(merged.regenerated, ["deps.lock"]);
      assert.deepEqual(await broken({ ws, theirs }), []);

      await editMerge({ ws, ours, theirs }, () => write(text("edited", "z1")));
      assert.deepEqual(await broken({ ws, theirs }), [
        "base-change-lost",
        "lockfile-without-manifest",
      ]);
    } finally {
      await lease.release();
    }
  });

  it("lays out a lockfile that merged as text and could not be rebuilt", async () => {
    const text = (first: string, last: string): string =>
      [first, ...Array.from({ length: 12 }, () => "same"), last, ""].join("\n");
    await origin.branch("norebuild", "main");
    await origin.commit("norebuild", { "deps.lock": text("a1", "z1") }, "seed");
    await origin.branch("norebuild-topic", "norebuild");
    const ours = await origin.commit(
      "norebuild-topic",
      { "deps.lock": text("a2", "z1") },
      "our side",
    );
    const theirs = await origin.commit("norebuild", { "deps.lock": text("a1", "z2") }, "theirs");
    const lease = await rig.checkout("norebuild-topic", ours);
    try {
      const ws = lease.workspace;
      const regenerate = () => Promise.resolve(null);
      const auth = { url: origin.url };
      const outcome = await rig.host.mergeBase(ws, "norebuild", auth, { regenerate });
      assert.deepEqual(outcome.kind === "conflict" && outcome.conflictedPaths, []);
      const open = await rig.host.openConflict(ws, theirs);
      assert.deepEqual([open.files, open.lockfiles], [[], ["deps.lock"]]);
      assert.deepEqual(open.withoutCommand, []);
    } finally {
      await lease.release();
    }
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
