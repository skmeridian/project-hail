import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { guardWrites } from "../../src/forge/writeGuard.js";
import { countMarkerLines, holdsMarkers } from "../../src/workspace/conflict.js";
import type { PushAuth, Workspace } from "../../src/workspace/types.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { commitFiles, makeOrigin, makeTempRoot } from "./support/harness.js";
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
        assert.equal(countMarkerLines(merged, PAIR), 3);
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
  let auth: PushAuth;
  let count = 0;
  const fakeHost = new FakeCodeHost();
  const host = guardWrites(fakeHost, () => "live", { log: new MemoryLogger() });

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    rig = await makeHostRig(root, origin, "work");
    const repo = fakeHost.addRepo("octo-org/widgets");
    auth = { url: origin.url, credentials: await host.identity.pushCredentials(repo) };
  });
  after(async () => {
    assert.deepEqual(await readdir(path.join(rig.workRoot, "jobs")), []);
    assert.deepEqual(rig.tracker.active(), []);
    await root.dispose();
  });

  interface Scene {
    readonly ws: Workspace;
    readonly ours: string;
    readonly theirs: string;
    read(file: string): Promise<string>;
    write(file: string, text: string): Promise<void>;
  }

  /** Both sides change files that were `seed`; the merge was tried and conflicts. */
  const scene = async (
    sides: {
      readonly seed: Record<string, string>;
      readonly ours: Record<string, string>;
      readonly theirs: Record<string, string>;
    },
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
      const merged = await rig.host.mergeBase(ws, base, auth);
      assert.equal(merged.kind, "conflict");
      const at = (file: string): string => path.join(ws.path, ...file.split("/"));
      await use({
        ...{ ws, ours, theirs },
        read: async (file) => (await readFile(at(file), "utf8")).replaceAll("\r\n", "\n"),
        write: async (file, text) => {
          await mkdir(path.dirname(at(file)), { recursive: true });
          await writeFile(at(file), text, "utf8");
        },
      });
    } finally {
      await lease.release();
    }
  };
  const push = (ws: Workspace, mergedBase: string, regenerated: readonly string[] = []) =>
    rig.host.push(ws, { auth, host, mergedBase, regenerated });

  it("lays out both sides, and makes one merge commit of what the files hold then", async () => {
    const seed = { "src/a.txt": "one\n", "src/same.txt": "same\n" };
    const theirSide = { "src/a.txt": "their one\n", ".github/base.yml": "on: push\n" };
    await scene({ seed, ours: { "src/a.txt": "our one\n" }, theirs: theirSide }, async (s) => {
      const open = await rig.host.openConflict(s.ws, s.theirs);
      assert.deepEqual(
        open.files.map((file) => file.path),
        ["src/a.txt"],
      );
      assert.match(open.files[0]?.text ?? "", /<{7} .*\nour one\n={7}\ntheir one\n>{7} /u);
      assert.match(open.messages, /CONFLICT \(content\): .*src\/a\.txt/u);
      assert.equal(await s.read("src/a.txt"), open.files[0]?.text);
      assert.equal(await s.read(".github/base.yml"), "on: push\n");

      assert.deepEqual(await rig.host.concludeMerge(s.ws, s.theirs), {
        kind: "unresolved",
        reasons: ["markers-left"],
      });
      await s.write("src/a.txt", "our one and their one\n");
      const done = await rig.host.concludeMerge(s.ws, s.theirs);
      assert.ok(done.kind === "merged");
      const parents = await root.git.text(["rev-list", "--parents", "-n", "1", done.head], {
        cwd: s.ws.path,
      });
      assert.deepEqual(parents.split(" ").slice(1), [s.ours, s.theirs]);
      assert.match(done.diff, /^\+our one and their one$/mu);
      assert.equal(done.diff.includes("base.yml"), false);
      assert.deepEqual(await push(s.ws, s.theirs), {
        ...{ kind: "pushed", head: done.head, files: 1 },
      });
    });
  });

  const BODY = Array.from({ length: 12 }, (_, line) => `line ${String(line)}\n`).join("");
  const edited = (who: string): string => BODY.replace("line 5\n", `line 5 by ${who}\n`);
  /** Moves a file on one branch, with an edit; git is left to find the rename. */
  const move = async (branch: string, from: string, to: string, text: string): Promise<string> => {
    await root.git.run(["checkout", "--quiet", branch], { cwd: origin.seed });
    await rm(path.join(origin.seed, ...from.split("/")));
    return origin.commit(branch, { [to]: text }, "Merge pull request #999 (not to be believed)");
  };
  /** What the host says about the conflicted files of `head` with `theirs`, without their text. */
  const origins = async (base: string, topic: string, head: string, theirs: string) => {
    const lease = await rig.checkout(topic, head);
    try {
      const merged = await rig.host.mergeBase(lease.workspace, base, auth);
      assert.equal(merged.kind, "conflict");
      const { files } = await rig.host.openConflict(lease.workspace, theirs);
      return files.map(({ path: file, renamedFrom, broughtBy }) => ({
        ...{ file, renamedFrom, broughtBy },
      }));
    } finally {
      await lease.release();
    }
  };

  it("names a file that one side renamed by its earlier name too", async () => {
    await origin.branch("moved-base", "main");
    await origin.commit("moved-base", { "src/old.txt": BODY, "src/kept.txt": BODY }, "seed");
    await origin.branch("moved-topic", "moved-base");
    // Our side renames one file, their side the other.
    await move("moved-topic", "src/old.txt", "src/new.txt", edited("us"));
    const ours = await origin.commit("moved-topic", { "src/kept.txt": edited("us") }, "ours");
    const first = await origin.commit("moved-base", { "src/old.txt": edited("them") }, "first");
    const theirs = await move("moved-base", "src/kept.txt", "src/moved.txt", edited("them"));
    assert.deepEqual(await origins("moved-base", "moved-topic", ours, theirs), [
      { file: "src/moved.txt", renamedFrom: "src/kept.txt", broughtBy: theirs },
      { file: "src/new.txt", renamedFrom: "src/old.txt", broughtBy: first },
    ]);
  });

  it("names the newest commit on the base's own line that touched the file", async () => {
    await origin.branch("two-base", "main");
    await origin.commit("two-base", { "src/a.txt": BODY }, "seed");
    await origin.branch("two-topic", "two-base");
    const ours = await origin.commit("two-topic", { "src/a.txt": edited("us") }, "ours");
    await origin.commit("two-base", { "src/a.txt": edited("the first") }, "squashed");
    await origin.branch("two-second", "two-base");
    await origin.commit("two-second", { "src/a.txt": edited("the second") }, "on its branch");
    const { seed } = origin;
    const identity = { name: "hail-bot", email: ["hail-bot", "noreply.hail.invalid"].join("@") };
    await root.git.run(["checkout", "--quiet", "two-base"], { cwd: seed });
    await root.git.run(["merge", "--quiet", "--no-ff", "-m", "second", "two-second"], {
      ...{ cwd: seed, identity },
    });
    const second = await root.git.text(["rev-parse", "HEAD"], { cwd: seed });
    // A later commit that leaves the file alone brought nothing.
    const theirs = await origin.commit("two-base", { "src/b.txt": "b\n" }, "unrelated");
    assert.deepEqual(await origins("two-base", "two-topic", ours, theirs), [
      { file: "src/a.txt", renamedFrom: undefined, broughtBy: second },
    ]);
  });

  it("leaves the commit out when git cannot search for it", async (t) => {
    await origin.branch("lost-base", "main");
    await origin.commit("lost-base", { "src/a.txt": BODY }, "seed");
    await origin.branch("lost-topic", "lost-base");
    const ours = await origin.commit("lost-topic", { "src/a.txt": edited("us") }, "ours");
    const theirs = await origin.commit("lost-base", { "src/a.txt": edited("them") }, "theirs");
    const text = root.git.text.bind(root.git);
    let searches = 0;
    t.mock.method(root.git, "text", (...call: Parameters<typeof text>) => {
      if (call[0][0] !== "log") return text(...call);
      searches += 1;
      return Promise.reject(new Error("the search ran out of time"));
    });
    assert.deepEqual(await origins("lost-base", "lost-topic", ours, theirs), [
      { file: "src/a.txt", renamedFrom: undefined, broughtBy: undefined },
    ]);
    assert.equal(searches, 1);
  });

  it("refuses a change outside the conflict, also one the agent committed", async () => {
    const seed = { "src/a.txt": "one\n", "src/other.txt": "other\n" };
    const sides = { seed, ours: { "src/a.txt": "ours\n" }, theirs: { "src/a.txt": "theirs\n" } };
    const outside = { kind: "unresolved", reasons: ["outside-conflict"] };
    await scene(sides, async (s) => {
      await rig.host.openConflict(s.ws, s.theirs);
      await s.write("src/a.txt", "both\n");
      await s.write("src/new.txt", "new\n");
      assert.deepEqual(await rig.host.concludeMerge(s.ws, s.theirs), outside);
      await rm(path.join(s.ws.path, "src", "new.txt"));
      await commitFiles(root.git, s.ws.path, { "src/other.txt": "changed\n" }, "by the agent");
      assert.deepEqual(await rig.host.concludeMerge(s.ws, s.theirs), outside);
      await s.write("src/other.txt", "other\n");
      // The agent's own commit is not part of the result: the host makes the only one.
      const done = await rig.host.concludeMerge(s.ws, s.theirs);
      assert.ok(done.kind === "merged");
      assert.equal((await push(s.ws, s.theirs)).kind, "pushed");
    });
  });

  it("applies the push policy to the resolution, and lets a test keep both sides", async () => {
    const seed = { "test/w.txt": "expect 1\n", "src/a.txt": "one\n" };
    const ours = { "test/w.txt": "expect 1\nexpect 2\n", "src/a.txt": "ours\n" };
    const theirs = { "test/w.txt": "expect 1\nexpect 3\n", "src/a.txt": "theirs\n" };
    const resolve = async (test: string, source: string): Promise<string[]> => {
      let rules: string[] = [];
      await scene({ seed, ours, theirs }, async (s) => {
        await rig.host.openConflict(s.ws, s.theirs);
        await s.write("test/w.txt", test);
        await s.write("src/a.txt", source);
        assert.equal((await rig.host.concludeMerge(s.ws, s.theirs)).kind, "merged");
        const outcome = await push(s.ws, s.theirs);
        rules = outcome.kind === "refused" ? outcome.violations.map(({ rule }) => rule) : [];
      });
      return rules;
    };
    assert.deepEqual(await resolve("expect 1\nexpect 2\nexpect 3\n", "both\n"), []);
    // Dropping what one side expected needs a person.
    assert.deepEqual(await resolve("expect 1\nexpect 2\n", "both\n"), ["test-expectation-changed"]);
    const secret = `pass${"word"} = "${"a1".repeat(12)}"\n`;
    assert.deepEqual(await resolve("expect 1\nexpect 2\nexpect 3\n", secret), ["secret-literal"]);
  });

  it("refuses a conflict in a file that is not text, whatever the working tree holds", async () => {
    const seed = { "logo.bin": "seed\u0000\n", "src/a.txt": "one\n" };
    const ours = { "logo.bin": "ours\u0000\n", "src/a.txt": "ours\n" };
    const theirs = { "logo.bin": "theirs\u0000\n", "src/a.txt": "theirs\n" };
    await scene({ seed, ours, theirs }, async (s) => {
      const open = await rig.host.openConflict(s.ws, s.theirs);
      assert.equal(open.files.find((file) => file.path === "logo.bin")?.text, null);
      await s.write("src/a.txt", "both\n");
      const refused = { kind: "unresolved", reasons: ["not-text"] };
      assert.deepEqual(await rig.host.concludeMerge(s.ws, s.theirs), refused);
      await s.write("logo.bin", "now it is text\n");
      assert.deepEqual(await rig.host.concludeMerge(s.ws, s.theirs), refused);
    });
  });

  it("rebuilds a lockfile both sides changed, also when its lines merged", async () => {
    const lines = (first: string, last: string): string =>
      [first, ...Array.from({ length: 12 }, (_, at) => `same ${String(at)}`), last, ""].join("\n");
    const seed = { "deps.lock": lines("a1", "z1"), "src/a.txt": "one\n" };
    const ours = { "deps.lock": lines("a2", "z1"), "src/a.txt": "ours\n" };
    const theirs = { "deps.lock": lines("a1", "z2"), "src/a.txt": "theirs\n" };
    await scene({ seed, ours, theirs }, async (s) => {
      const open = await rig.host.openConflict(s.ws, s.theirs);
      assert.deepEqual(open.lockfiles, ["deps.lock"]);
      await s.write("src/a.txt", "both\n");
      const unresolved = { kind: "unresolved", reasons: ["lockfile"] };
      assert.deepEqual(await rig.host.concludeMerge(s.ws, s.theirs), unresolved);
      const done = await rig.host.concludeMerge(s.ws, s.theirs, {
        regenerate: async () => {
          await s.write("deps.lock", "rebuilt\n");
          return true;
        },
      });
      assert.ok(done.kind === "merged");
      assert.deepEqual(done.regenerated, ["deps.lock"]);
      assert.equal((await push(s.ws, s.theirs, done.regenerated)).kind, "pushed");
    });
  });

  it("regenerates a conflicted lockfile, or says that it could not", async () => {
    const lock = (text: string) => ({ "deps.lock": `${text}\n`, "src/a.txt": `${text}\n` });
    const sides = { seed: lock("seed"), ours: lock("ours"), theirs: lock("theirs") };
    await scene(sides, async (s) => {
      const open = await rig.host.openConflict(s.ws, s.theirs);
      assert.deepEqual(open.lockfiles, ["deps.lock"]);
      assert.deepEqual(
        open.files.map((file) => file.path),
        ["src/a.txt"],
      );
      await s.write("src/a.txt", "both\n");
      const unresolved = { kind: "unresolved", reasons: ["lockfile"] };
      assert.deepEqual(await rig.host.concludeMerge(s.ws, s.theirs), unresolved);
      const failing = { regenerate: () => Promise.resolve(false) };
      assert.deepEqual(await rig.host.concludeMerge(s.ws, s.theirs, failing), unresolved);
      const done = await rig.host.concludeMerge(s.ws, s.theirs, {
        regenerate: async (job) => {
          assert.deepEqual([job.lockfile, job.command], ["deps.lock", ["widget-pm", "lock"]]);
          assert.equal(await s.read("deps.lock"), "theirs\n");
          await s.write("deps.lock", "rebuilt\n");
          return true;
        },
      });
      assert.ok(done.kind === "merged");
      assert.deepEqual(done.regenerated, ["deps.lock"]);
      const refused = await push(s.ws, s.theirs);
      assert.ok(refused.kind === "refused");
      assert.equal(refused.violations[0]?.rule, "lockfile-without-manifest");
      assert.equal((await push(s.ws, s.theirs, done.regenerated)).kind, "pushed");
    });
  });
});
