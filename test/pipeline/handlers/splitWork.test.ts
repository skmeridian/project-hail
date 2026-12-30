import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BuildItem, BuildItemInsert } from "../../../src/core/buildItems.js";
import { LeaseLostError } from "../../../src/core/types.js";
import { known } from "../../../src/forge/types.js";
import type { BuildSettings } from "../../../src/pipeline/handlers/ports.js";
import { BUILD, LABELLED, MINUTE, PLAN, setup } from "./buildLookFixture.js";
import { BOT_ID } from "./harness.js";

type Setup = Awaited<ReturnType<typeof setup>>;
const PART = {
  change: "Fix #7 and `now`.",
  files: ["src/example.ts"],
  estimatedLines: 2,
  noTest: "documentation",
};
const NAMES = ["one", "two", "three", "four"];

const parts = (count: number, round = 1, first = 1): BuildItem["parts"] =>
  Array.from({ length: count }, (_, index) => ({
    ...{ number: first + index, round, issue: null },
    ...{ created: false, linked: false, done: false },
  }));

/** Issue 12 was split into parts, and none of them exists yet. */
async function split(
  count = 3,
  over: Partial<BuildItemInsert> = {},
  build: Partial<BuildSettings> = {},
  capabilities = {},
): Promise<Setup> {
  const s = await setup(build, {}, { capabilities });
  s.issue(12);
  await s.stands(12, {
    ...{ state: "split", planNumber: 1, planDigest: "a".repeat(64), parts: parts(count) },
    plan: { ...PLAN, parts: NAMES.slice(0, count).map((change) => ({ ...PART, change })) },
    ...over,
  });
  return s;
}

/** The issues a look asked to be looked at next. */
const asked = ({ queued }: Awaited<ReturnType<Setup["look"]>>) =>
  queued.map((payload) => (payload as { issue: number }).issue);

const children = (s: Setup) =>
  s.w.host
    .peekIssues(s.repo)
    .filter(({ author }) => author.id === BOT_ID)
    .sort((a, b) => a.ref.number - b.ref.number);

/** The rows of the parts: part, the issue it waits for, state. */
async function rows(s: Setup) {
  const all = await s.items.list(s.key(12));
  return all
    .filter(({ parentIssue }) => parentIssue === 12)
    .sort((a, b) => a.issue - b.issue)
    .map(({ part, waitsFor, state }) => [part, waitsFor, state]);
}

async function put(s: Setup, issue: number, to: BuildItem["state"], reason = "test") {
  const row = await s.row(issue);
  assert.equal(
    await s.items.compareAndSet(s.key(issue), row.state, row.revision, to, { reason }),
    true,
  );
}

describe("an issue that was split", () => {
  it("goes on from the plan, or from the approval of it, to its first part", async () => {
    const big = { ...PLAN, estimatedLines: 500, parts: [PART, PART] };
    for (const whenTooBig of ["split", "ask"] as const) {
      const s = await setup({ rules: { ...BUILD.rules, whenTooBig } });
      s.issue(12);
      s.answers(big);
      await s.look();
      let look = await s.look();
      if (whenTooBig === "ask") {
        assert.equal((await s.row(12)).state, "question");
        s.w.clock.advance(MINUTE);
        s.writes("bot:approve");
        look = await s.look();
      }
      const row = await s.row(12);
      if (children(s).length === 0) {
        assert.equal(row.state, "split");
        assert.ok(row.nextTryAt !== null && row.nextTryAt <= s.w.clock.now(), "found when it dies");
        assert.ok(asked(look).includes(12));
        await s.look();
      }
      assert.equal(children(s).length, 2, whenTooBig);
    }
  });

  it("links a part later when the link failed, and takes a refusal once", async () => {
    const s = await split(1);
    s.w.host.fail("issueParts.link", "transient", { times: 1 });
    await s.look().catch(() => undefined);
    assert.equal((await rows(s)).length, 1);
    s.w.clock.advance(31 * MINUTE);
    await s.look();
    assert.equal((await s.row(12)).parts[0]?.linked, true);

    const no = await split(1);
    no.w.host.fail("issueParts.link", "forbidden", { times: 1 });
    await no.look();
    no.w.clock.advance(31 * MINUTE);
    await no.look();
    const tried = no.w.host.calls.filter(({ op }) => op === "issueParts.link").length;
    assert.deepEqual([tried, (await no.row(12)).parts[0]?.linked], [1, false]);
  });

  it("gets its parts in order, with rows and links, and says so once", async () => {
    const s = await split();
    const first = await s.look();
    assert.equal(first.reason, "build-split");
    const made = children(s);
    const [a = 0, b = 0, c = 0] = made.map(({ ref }) => ref.number);
    assert.equal(made.length, 3);
    assert.match(made[0]?.title ?? "", /^Part 1 of #12: one$/u);
    assert.match(made[1]?.body ?? "", new RegExp(`starts when #${String(a)} is done`, "u"));
    assert.deepEqual(await rows(s), [
      [1, null, "waiting"],
      [2, a, "waiting"],
      [3, b, "waiting"],
    ]);
    const row = await s.row(12);
    assert.deepEqual(
      row.parts.map(({ issue, created, linked, done }) => [issue, created, linked, done]),
      [a, b, c].map((issue) => [issue, true, true, false]),
    );
    assert.deepEqual(
      s.said.map(({ reason }) => reason),
      ["build-split-created"],
    );
    assert.match(
      s.written()[0]?.body ?? "",
      new RegExp(`#${String(a)}, #${String(b)}, #${String(c)}`, "u"),
    );
    assert.ok(row.nextTryAt !== null && row.nextTryAt > s.w.clock.now(), "it is looked at again");
    assert.deepEqual(asked(first), [a]);
    await s.look();
    assert.deepEqual([children(s).length, s.written().length], [3, 1]);
  });

  it("is quiet about the split when the setting says so", async () => {
    const s = await split(2, {}, { rules: { ...BUILD.rules, splitNotice: "none" } });
    await s.look();
    assert.deepEqual([children(s).length, s.written().length], [2, 0]);
  });

  it("has one issue per part wherever the worker dies, before or after the write", async () => {
    let writes = 0;
    for (const performed of [false, true]) {
      // The first round loses nothing. It counts the writes.
      for (let last = 0; last <= writes; last += 1) {
        const s = await split(2);
        const items = s.items as { -readonly [K in keyof typeof s.items]: (typeof s.items)[K] };
        let count = 0;
        let alive = true;
        const mortal = async <R>(write: () => Promise<R>): Promise<R> => {
          if (!alive) throw new LeaseLostError();
          count += 1;
          if (count !== last) return write();
          alive = false;
          if (performed) await write();
          throw new LeaseLostError();
        };
        const real = {
          insert: items.insert.bind(items),
          set: items.compareAndSet.bind(items),
        };
        s.w.host.around = mortal;
        items.insert = (...args) => mortal(() => real.insert(...args));
        items.compareAndSet = (...args) => mortal(() => real.set(...args));
        await s.look().catch(() => undefined);
        writes = Math.max(writes, count);
        const at = `write ${String(last)}, ${performed ? "performed" : "not performed"}`;
        // Another worker goes on. What a lost write came to is proved by readings with time between.
        alive = true;
        count = Number.NEGATIVE_INFINITY;
        for (let look = 0; look < 6; look += 1) {
          s.w.clock.advance(31 * MINUTE);
          await s.look().catch(() => undefined);
        }
        const row = await s.row(12);
        assert.deepEqual([children(s).length, row.state], [2, "split"], at);
        assert.deepEqual(
          row.parts.map(({ issue }) => issue),
          children(s).map(({ ref }) => ref.number),
          at,
        );
        assert.deepEqual(
          (await rows(s)).map(([part]) => part),
          [1, 2],
          at,
        );
        assert.equal(s.written().length, 1, at);
      }
    }
    assert.ok(writes >= 8, `only ${String(writes)} writes were tried`);
  });

  it("creates nothing while Hail's own issues cannot all be read, nor for a copied marker", async () => {
    const s = await split(1);
    s.w.host.fail("issueParts.create", "transient", { times: 1 });
    s.w.host.fail("issueParts.findByMarker", "transient", { times: 3 });
    for (let look = 0; look < 3; look += 1) {
      s.w.clock.advance(31 * MINUTE);
      await s.look().catch(() => undefined);
    }
    assert.equal(children(s).length, 0);
    s.w.host.clearFailures();
    const marker = "<!-- hail.part-00000000.12.1.1 -->";
    s.w.host.addIssue({ slug: s.repo.slug, author: "mallory", body: marker });
    for (let look = 0; look < 4; look += 1) {
      s.w.clock.advance(31 * MINUTE);
      await s.look().catch(() => undefined);
    }
    assert.equal(children(s).length, 1);
  });

  it("stops creating when the label goes between two parts, and the parts end silently", async () => {
    const s = await split(2);
    s.w.host.whenSent("issueParts.link", () => {
      s.w.host.whileWaiting("issueParts.create", () => {
        s.issue(12, { labels: known([]) });
      });
    });
    assert.equal((await s.look()).reason, "build-split-paused");
    assert.equal(children(s).length, 1);
    const look = await s.look();
    const child = children(s)[0]?.ref.number ?? 0;
    assert.equal(look.reason, "build-label-gone");
    assert.deepEqual(asked(look), [child]);
    assert.equal((await s.look(child)).reason, "build-parent-gone");
    await s.look(child);
    assert.deepEqual(
      [(await s.row(child)).state, s.written(child).length, s.said.map(({ reason }) => reason)],
      ["stopped", 0, ["build-label-gone"]],
    );
  });

  it("names an issue that was created but not noted when the label goes", async () => {
    const s = await split(2);
    const items = s.items as { -readonly [K in keyof typeof s.items]: (typeof s.items)[K] };
    const set = items.compareAndSet.bind(items);
    items.compareAndSet = () => Promise.reject(new LeaseLostError());
    await s.look().catch(() => undefined);
    items.compareAndSet = set;
    const [made] = children(s);
    assert.ok(made);
    s.w.clock.advance(31 * MINUTE);
    s.issue(12, { labels: known([]) });
    assert.equal((await s.look()).reason, "build-label-gone");
    const said = s.written().at(-1)?.body ?? "";
    assert.match(said, new RegExp(`created #${String(made.ref.number)} for part 1`, "u"));
  });

  it("ends although nobody may read what Hail created, and names a later part when an earlier one stops", async () => {
    const no = await split(2);
    no.issue(12, { labels: known([]) });
    no.w.host.fail("issueParts.findByMarker", "forbidden", { times: 9 });
    assert.equal((await no.look()).reason, "build-label-gone");
    assert.match(no.written().at(-1)?.body ?? "", /could not read whether an issue for part 1/u);

    const s = await split(2);
    const items = s.items as { -readonly [K in keyof typeof s.items]: (typeof s.items)[K] };
    const set = items.compareAndSet.bind(items);
    items.compareAndSet = (...args) =>
      children(s).length === 2 ? Promise.reject(new LeaseLostError()) : set(...args);
    await s.look().catch(() => undefined);
    items.compareAndSet = set;
    const [first, second] = children(s).map(({ ref }) => ref.number);
    s.w.clock.advance(31 * MINUTE);
    await put(s, first ?? 0, "stopped");
    assert.equal((await s.look()).reason, "build-part-stopped");
    const said = s.written().at(-1)?.body ?? "";
    assert.match(said, new RegExp(`created #${String(second)} for part 2`, "u"));
  });

  it("asks a person when the code host cannot create parts", async () => {
    const s = await split(2, {}, {}, { issueParts: false });
    assert.equal((await s.look()).reason, "build-split-unsupported");
    const row = await s.row(12);
    assert.deepEqual([row.state, row.questionCommentId], ["question", s.written()[0]?.id]);
    assert.match(s.written()[0]?.body ?? "", /by hand, or write `bot:answer`/u);
    assert.equal(children(s).length, 0);
  });

  it("does nothing in shadow mode, and nothing on hold", async () => {
    const s = await split(2);
    s.w.mode = "shadow";
    await s.look();
    const held = await split(2, { held: "a-person" });
    assert.equal((await held.look()).reason, "build-held");
    assert.deepEqual([(await s.row(12)).state, (await s.row(12)).revision], ["split", 0]);
    const next = (await held.row(12)).nextTryAt;
    assert.ok(next !== null && next > held.w.clock.now(), "a hold is not due at every look");
    assert.deepEqual([children(s).length, children(held).length], [0, 0]);
  });
});

describe("a part of a split", () => {
  const issueOf = (s: Setup, part: number): number => children(s)[part - 1]?.ref.number ?? 0;

  it("is planned without a label of its own, in order, and is never split again", async () => {
    const s = await split(2);
    await s.look();
    assert.equal((await s.look(issueOf(s, 2))).reason, "build-not-startable");
    s.answers({ ...PLAN, estimatedLines: 500, parts: [PART, PART] });
    assert.equal((await s.look(issueOf(s, 1))).reason, "build-part-too-big");
    assert.equal((await s.row(issueOf(s, 1))).state, "question");
  });

  it("starts when the one before it is done, and the last one ends the split", async () => {
    const s = await split(2);
    await s.look();
    await put(s, issueOf(s, 1), "done");
    const next = await s.look();
    assert.deepEqual(asked(next), [issueOf(s, 2)]);
    s.answers({
      ...PLAN,
      ...{
        test: undefined,
        premise: "already-done",
        change: "nothing to change",
        files: [],
        estimatedLines: 0,
      },
      evidence: [{ file: "src/example.ts", line: 1, quote: "export const a = 1;" }],
    });
    const last = await s.look(issueOf(s, 2));
    assert.deepEqual([(await s.row(issueOf(s, 2))).state, asked(last)], ["done", [12]]);
    assert.equal((await s.look()).reason, "build-split-done");
    const row = await s.row(12);
    assert.deepEqual([row.state, row.parts.every(({ done }) => done)], ["done", true]);
    assert.match(s.written().at(-1)?.body ?? "", /Close it when nothing else is left/u);
    assert.equal(s.w.host.peekIssues(s.repo).find(({ ref }) => ref.number === 12)?.state, "open");
    await s.look();
    assert.equal(s.written().length, 2);
  });

  it("waits until the default branch shows the merge before it, and says so when that lasts", async () => {
    const s = await split(2);
    await s.look();
    const [first, second] = [issueOf(s, 1), issueOf(s, 2)];
    const { ref } = s.w.host.addPr({ slug: "octo-org/widgets", number: 90, state: "merged" });
    s.w.host.editPr(ref, { mergeCommit: "" });
    const row = await s.row(first);
    await s.items.compareAndSet(s.key(first), row.state, row.revision, "done", {
      ...{ reason: "build-merged", pullNumber: 90, pullState: "merged", completion: "full" },
    });
    assert.deepEqual(asked(await s.look()), [second]);
    assert.equal((await s.look(second)).reason, "build-merge-unread");
    assert.equal(s.runs(), 0);
    const next = (await s.row(second)).nextTryAt?.getTime() ?? 0;
    const wait = next - s.w.clock.now().getTime();
    assert.ok(wait > 0 && wait <= 10 * MINUTE, "it looks again soon");
    const said = () => s.written(second).filter(({ body }) => /does not show that yet/u.test(body));
    for (let count = 0; count < 20; count += 1) {
      if (count === 3) assert.equal(said().length, 0, "not at once");
      s.w.clock.advance(11 * MINUTE);
      assert.equal((await s.look(second)).reason, "build-merge-unread");
    }
    assert.equal(said().length, 1);
    s.w.host.editPr(ref, { mergeCommit: "f".repeat(40) });
    // A question that fails is a wait as well, and no error of the look.
    s.w.host.fail("prs.mergedInto", "not_found", { times: 1 });
    s.w.clock.advance(11 * MINUTE);
    assert.equal((await s.look(second)).reason, "build-merge-unread");
    s.answers(PLAN);
    s.w.clock.advance(11 * MINUTE);
    await s.look(second);
    assert.equal(s.runs(), 1);
  });

  it("does not start behind a part that was merged into another branch", async () => {
    const s = await split(2);
    await s.look();
    const first = issueOf(s, 1);
    const row = await s.row(first);
    await s.items.compareAndSet(s.key(first), row.state, row.revision, "stopped", {
      ...{ reason: "build-merged-elsewhere", pullNumber: 90, pullState: "merged" },
    });
    assert.equal((await s.look()).reason, "build-part-stopped");
    assert.equal((await s.row(issueOf(s, 2))).state, "stopped");
  });

  it("that stops ends the parts behind it, with one notice on the parent", async () => {
    const s = await split(3);
    await s.look();
    await put(s, issueOf(s, 1), "stopped");
    assert.equal((await s.look()).reason, "build-part-stopped");
    assert.deepEqual(
      (await rows(s)).map(([, , state]) => state),
      ["stopped", "stopped", "stopped"],
    );
    assert.equal((await s.row(12)).state, "stopped");
    assert.match(s.written().at(-1)?.body ?? "", /Part 1 stopped/u);
    await s.look(issueOf(s, 2));
    assert.equal(s.written(issueOf(s, 2)).length, 0);
  });

  it("whose row belongs to something else ends the split, also at a later look", async () => {
    const s = await split(2);
    await s.look();
    const foreign = issueOf(s, 2);
    const items = s.items as { -readonly [K in keyof typeof s.items]: (typeof s.items)[K] };
    const get = items.get.bind(items);
    items.get = async (key) => {
      const row = await get(key);
      return row !== null && key.issue === foreign
        ? { ...row, parentIssue: null, part: null }
        : row;
    };
    assert.equal((await s.look()).reason, "build-split");
    assert.equal((await s.row(12)).state, "split");
    await put(s, issueOf(s, 1), "done");
    assert.equal((await s.look()).reason, "build-part-row-conflict");
    assert.equal((await s.row(12)).state, "stopped");
  });

  it("that a person closed ends those behind it at once, and those before it go on", async () => {
    const s = await split(4);
    await s.look();
    await put(s, issueOf(s, 1), "planning");
    await s.w.host.issueParts?.close(s.repo, issueOf(s, 3));
    await s.look(issueOf(s, 3));
    const states = async () => (await rows(s)).map(([, , state]) => state);
    for (const [done, state] of [
      [1, "planning"],
      [2, "waiting"],
    ] as const) {
      assert.equal((await s.look()).reason, "build-split");
      assert.deepEqual(
        [(await states())[done - 1], (await states()).slice(2)],
        [state, ["stopped", "stopped"]],
      );
      assert.deepEqual([(await s.row(12)).state, s.written().length], ["split", 1]);
      await put(s, issueOf(s, done), "done");
    }
    assert.equal((await s.look()).reason, "build-part-stopped");
    assert.deepEqual(await states(), ["done", "done", "stopped", "stopped"]);
    const row = await s.row(12);
    assert.deepEqual(
      [row.state, row.parts.map(({ done }) => done)],
      ["stopped", [true, true, false, false]],
    );
    assert.match(s.written().at(-1)?.body ?? "", /Part 3 stopped/u);
    assert.equal(s.written().length, 2);
  });

  it("that a person closed counts as stopped, not as done", async () => {
    const s = await split(2);
    await s.look();
    await s.w.host.issueParts?.close(s.repo, issueOf(s, 1));
    const look = await s.look(issueOf(s, 1));
    assert.equal(look.reason, "issue-closed");
    assert.ok(asked(look).includes(12));
    assert.equal((await s.look()).reason, "build-part-stopped");
  });

  it("waits while its parent cannot be read, and stops for the label of a stranger", async () => {
    const s = await split(1);
    await s.look();
    s.gone(12);
    assert.equal((await s.look(issueOf(s, 1))).reason, "issue-facts-unread");
    s.issue(12, {
      applied: known([{ label: "bot:build", accountId: known("u-bob"), at: known(LABELLED) }]),
    });
    s.w.clock.advance(10 * MINUTE);
    assert.equal((await s.look(issueOf(s, 1))).reason, "build-parent-not-opted-in");
    assert.equal(s.runs(), 0);
  });

  it("stops when a stranger changed the parent's text, and goes on after a maintainer's edit", async () => {
    const edited = (editor: string) => ({
      body: known("Something else."),
      bodyEdits: known({
        edits: [{ editorId: known(editor), at: known("2026-01-01T00:00:00.000Z") }],
        complete: true,
        lastEditedAt: "2026-01-01T00:00:00.000Z",
      }),
    });
    for (const [editor, reason] of [
      ["u-bob", "build-parent-gone"],
      ["u-mona", "build-planned"],
    ] as const) {
      const s = await split(1);
      await s.look();
      s.issue(12, edited(editor));
      if (editor === "u-mona") s.answers(PLAN);
      const look = await s.look(issueOf(s, 1));
      assert.equal(look.reason, reason, editor);
      assert.equal(s.runs(), editor === "u-bob" ? 0 : 1);
    }
  });

  it("without its row waits, also when somebody labels it", async () => {
    const s = await setup();
    s.issue(12, {
      authorId: known(BOT_ID),
      body: known("Text.\n<!-- hail.part-0123abcd.7.1.1 -->"),
    });
    assert.equal((await s.look()).reason, "issue-facts-unread");
    assert.equal(await s.items.get(s.key(12)), null);
  });

  it("of a later round keeps the earlier ones and counts on", async () => {
    const old = parts(1).map((part) => ({ ...part, issue: 5, created: true, done: true }));
    const s = await split(2, { round: 2, parts: [...old, ...parts(2, 2, 2)] });
    await s.look();
    assert.match(children(s)[0]?.title ?? "", /^Part 2 of #12: one$/u);
    assert.deepEqual(
      (await rows(s)).map(([part, waitsFor]) => [part, waitsFor]),
      [
        [2, null],
        [3, issueOf(s, 1)],
      ],
    );
    assert.equal((await s.row(12)).parts.length, 3);
  });
});
