import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, RateLimited, isHostError } from "../../../src/forge/types.js";
import type { Comment, ConsentGrant, ConsentPolicy } from "../../../src/forge/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import {
  createConsentReader,
  refreshCommandConsent,
  standingOff,
} from "../../../src/pipeline/consent/index.js";
import { withConsent } from "../../../src/pipeline/consent/index.js";
import type { OffStop, OptInByRole } from "../../../src/pipeline/consent/index.js";
import { MemoryCommandConsentStore } from "../../fakes/commandConsentStore.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { BOT, THREAD, actor, comment, ctx, grantBy, pull, ref } from "./support.js";

const label: ConsentPolicy = { mode: "label", label: "bot" };
const command: ConsentPolicy = { mode: "command", on: "bot:on", off: "bot:off" };

/** A scripted forge: `current` is what the next read returns or throws. */
function forge(initial: PullRequest | Error) {
  const state = { current: initial, reads: 0 };
  const getPr = (): Promise<PullRequest> => {
    state.reads += 1;
    return state.current instanceof Error
      ? Promise.reject(state.current)
      : Promise.resolve(state.current);
  };
  return { state, getPr };
}

const noStops = (): Promise<readonly OffStop[]> => Promise.resolve([]);

type GrantAnswer = ConsentGrant | null | Error;

/** By default the forge says alice applied the label. */
function reader(
  policy: ConsentPolicy,
  initial: PullRequest | Error,
  grant: GrantAnswer = grantBy("alice"),
) {
  const { state, getPr } = forge(initial);
  const store = new MemoryCommandConsentStore();
  const grants = { current: grant, reads: 0 };
  const stops: { current: readonly OffStop[] | Error } = { current: [] };
  const read = createConsentReader({
    ...ctx,
    policy,
    getPr,
    threadKeyOf: () => THREAD,
    commandStore: store,
    stopsOf: () =>
      stops.current instanceof Error
        ? Promise.reject(stops.current)
        : Promise.resolve(stops.current),
    labelAppliedBy: () => {
      grants.reads += 1;
      return grants.current instanceof Error
        ? Promise.reject(grants.current)
        : Promise.resolve(grants.current);
    },
  });
  return { state, store, read, grants, stops };
}

const onRecord = {
  threadKey: THREAD,
  state: "on",
  by: "alice",
  byId: "1001",
  commentId: "c1",
  at: "2026-01-01T00:00:00Z",
} as const;

describe("createConsentReader", () => {
  it("reads the pull request again on every call", async () => {
    const { state, read } = reader(label, pull({ labels: ["bot"] }));
    assert.equal((await read(ref)).granted, true);
    state.current = pull({ labels: [] });
    assert.equal((await read(ref)).granted, false);
    assert.equal(state.reads, 2);
  });

  it("fails closed when the forge read fails, and never throws", async () => {
    const failures = [
      new HostError("not_found", "gone", 404),
      new HostError("transient", "bad gateway", 502),
      new HostError("truncated", "too many"),
      new Error("socket hang up"),
    ];
    for (const failure of failures) {
      const decision = await reader(label, failure).read(ref);
      assert.equal(decision.granted, false);
      assert.equal(decision.authorTrusted, false);
      assert.equal(decision.reason, "unreadable");
      const lasting = failure instanceof HostError && failure.kind !== "transient";
      assert.equal(decision.lasting, lasting ? true : undefined, "what will be the same next time");
      const passing = isHostError(failure, "transient") ? true : undefined;
      assert.equal(decision.passing, passing, "what passes by itself");
    }
  });

  it("keeps a rate limit distinct and carries its reset time", async () => {
    const resetAt = new Date("2026-01-01T01:00:00Z");
    const decision = await reader(label, new RateLimited("slow down", "primary", resetAt)).read(
      ref,
    );
    assert.equal(decision.granted, false);
    assert.equal(decision.reason, "rate-limited");
    assert.equal(decision.retryAt, resetAt);
  });

  it("command: grants from the stored record", async () => {
    const { store, read } = reader(command, pull());
    assert.equal((await read(ref)).reason, "not-opted-in");
    await store.set(THREAD, onRecord, await store.markStale(THREAD));
    assert.equal((await read(ref)).granted, true);
  });

  it("does not read further for an author known only by a trusted login", async () => {
    // The allowlisted login, but the forge reported no account id, or another account's.
    for (const author of [{ login: "alice" }, { login: "alice", id: "9999" }]) {
      const viaCommand = reader(command, pull({ author }));
      await viaCommand.store.set(THREAD, onRecord, await viaCommand.store.markStale(THREAD));
      viaCommand.store.calls.length = 0;
      assert.equal((await viaCommand.read(ref)).reason, "author-untrusted");
      assert.deepEqual(viaCommand.store.calls, []);
      const viaLabel = reader(label, pull({ author, labels: ["bot"] }));
      assert.equal((await viaLabel.read(ref)).reason, "author-untrusted");
      assert.equal(viaLabel.grants.reads, 0);
    }
  });

  it("command: does not consult the store for an untrusted author", async () => {
    const { store, read } = reader(command, pull({ author: actor("mallory") }));
    await store.set(THREAD, onRecord, await store.markStale(THREAD));
    store.calls.length = 0;
    assert.equal((await read(ref)).reason, "author-untrusted");
    assert.deepEqual(store.calls, []);
  });

  it("command: fails closed on a store error, a stale entry and a missing store", async () => {
    const { store, read } = reader(command, pull());
    await store.set(THREAD, onRecord, await store.markStale(THREAD));
    store.failNext();
    assert.equal((await read(ref)).reason, "unreadable");
    await store.markStale(THREAD);
    const stale = await read(ref);
    assert.equal(stale.granted, false);
    assert.equal(stale.reason, "unreadable");

    const { getPr } = forge(pull());
    const noStore = createConsentReader({
      ...ctx,
      policy: command,
      getPr,
      threadKeyOf: () => THREAD,
      stopsOf: noStops,
    });
    assert.equal((await noStore(ref)).granted, false);
  });
});

describe("createConsentReader, a stop by off", () => {
  const labelled = pull({ labels: ["bot"] });
  // `grantBy` dates the label; a second either way decides.
  const at = Date.parse(grantBy("alice").at);
  const stop = (ms: number | null): OffStop => ({ saidAt: ms === null ? null : new Date(ms) });

  it("ends consent until the label was set again after it", async () => {
    const { read, stops } = reader(label, labelled);
    for (const [saidAt, granted] of [
      [at + 1_000, false],
      [at, false],
      [null, false],
      [at - 1_000, true],
    ] as const) {
      stops.current = [stop(saidAt)];
      assert.equal((await read(ref)).granted, granted, String(saidAt));
    }
    stops.current = [stop(at - 1_000), stop(at + 1_000)];
    assert.equal((await read(ref)).reason, "opted-out", "one that stands is enough");
  });

  it("ends consent for good where the opt-in has no time", async () => {
    const { read, stops } = reader(
      { mode: "branch", pattern: "**" },
      pull({ headBranch: "bot/widget" }),
    );
    assert.equal((await read(ref)).granted, true);
    stops.current = [stop(0)];
    assert.equal((await read(ref)).reason, "opted-out");
  });

  it("grants nothing when the stops cannot be read", async () => {
    const { read, stops } = reader(label, labelled);
    stops.current = new Error("no store");
    const decision = await read(ref);
    assert.deepEqual([decision.granted, decision.reason], [false, "unreadable"]);
  });
});

describe("createConsentReader, label mode", () => {
  const labelled = pull({ labels: ["bot"] });

  it("asks the forge who applied the label, every time, and only when it is there", async () => {
    const { state, read, grants } = reader(label, labelled);
    assert.equal((await read(ref)).granted, true);
    assert.equal((await read(ref)).granted, true);
    assert.equal(grants.reads, 2);
    state.current = pull({ labels: [] });
    assert.equal((await read(ref)).reason, "not-opted-in");
    state.current = pull({ labels: ["bot"], author: actor("mallory") });
    assert.equal((await read(ref)).reason, "author-untrusted");
    assert.equal(grants.reads, 2);
  });

  it("does not count a label applied by someone who may not opt in", async () => {
    for (const grant of [grantBy("mallory"), grantBy("hail-bot[bot]"), null]) {
      const decision = await reader(label, labelled, grant).read(ref);
      assert.equal(decision.granted, false);
      assert.equal(decision.reason, "granter-untrusted");
    }
  });

  it("sees a grant withdrawn between two reads", async () => {
    const { read, grants } = reader(label, labelled);
    assert.equal((await read(ref)).granted, true);
    // The label was removed and put back by someone else.
    grants.current = grantBy("mallory");
    assert.equal((await read(ref)).granted, false);
  });

  it("fails closed when the grant cannot be read", async () => {
    for (const failure of [
      new HostError("truncated", "too many events"),
      new HostError("transient", "bad gateway", 502),
      new Error("socket hang up"),
    ]) {
      const decision = await reader(label, labelled, failure).read(ref);
      assert.equal(decision.granted, false);
      assert.equal(decision.reason, "unreadable");
      assert.equal(decision.authorTrusted, true);
    }
    const resetAt = new Date("2026-01-01T01:00:00Z");
    const limited = await reader(
      label,
      labelled,
      new RateLimited("slow down", "primary", resetAt),
    ).read(ref);
    assert.equal(limited.granted, false);
    assert.equal(limited.reason, "rate-limited");
    assert.equal(limited.retryAt, resetAt);
  });

  it("grants nothing on a forge that cannot say who applied a label", async () => {
    const { getPr } = forge(labelled);
    const read = createConsentReader({
      ...ctx,
      policy: label,
      getPr,
      threadKeyOf: () => THREAD,
      stopsOf: noStops,
    });
    const decision = await read(ref);
    assert.equal(decision.granted, false);
    assert.equal(decision.reason, "unreadable");
  });
});

describe("withConsent", () => {
  it("runs the effect only when consent is granted at that moment", async () => {
    const { state, read } = reader(label, pull({ labels: ["bot"] }));
    let effects = 0;
    const effect = (): Promise<number> => Promise.resolve((effects += 1));
    assert.deepEqual(await withConsent(read, ref, effect), { ran: true, value: 1 });
    state.current = pull({ labels: [] });
    const second = await withConsent(read, ref, effect);
    assert.equal(second.ran, false);
    state.current = new HostError("transient", "bad gateway", 502);
    assert.equal((await withConsent(read, ref, effect)).ran, false);
    assert.equal(effects, 1);
  });
});

describe("opting in by a role on the code host", () => {
  const CAROL = { id: "3001", login: "carol" };
  const grant: ConsentGrant = { actor: CAROL, at: "2026-01-01T00:00:00Z" };
  function asked(answer: boolean | Error) {
    const about: string[] = [];
    const optInByRole: OptInByRole = (_repo, { id }) => {
      about.push(id);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    };
    return { about, optInByRole };
  }
  const labelled = (author: string, role: ReturnType<typeof asked>, by = grant) =>
    createConsentReader({
      stopsOf: noStops,
      ...{ ...ctx, policy: label, threadKeyOf: () => THREAD, optInByRole: role.optInByRole },
      getPr: () => Promise.resolve(pull({ labels: ["bot"], author: actor(author) })),
      labelAppliedBy: () => Promise.resolve(by),
    })(ref);

  it("takes the label of an account whose role allows it, and asks again every time", async () => {
    const role = asked(true);
    assert.equal((await labelled("alice", role)).granted, true);
    assert.equal((await labelled("alice", role)).granted, true);
    assert.deepEqual(role.about, ["3001", "3001"]);
    assert.equal((await labelled("alice", asked(false))).reason, "granter-untrusted");
  });

  it("does not ask about a listed person or the bot, and never lets a stranger's work in", async () => {
    const role = asked(true);
    assert.equal((await labelled("alice", role, grantBy("bob"))).granted, true);
    assert.equal((await labelled("alice", role, grantBy(BOT))).granted, false);
    assert.equal((await labelled("mallory", role)).reason, "author-untrusted");
    assert.deepEqual(role.about, []);
  });

  it("grants nothing when the role cannot be read, and says when to come back", async () => {
    const resetAt = new Date("2026-01-01T01:00:00Z");
    const limited = await labelled(
      "alice",
      asked(new RateLimited("slow down", "primary", resetAt)),
    );
    assert.deepEqual([limited.granted, limited.retryAt], [false, resetAt]);
    const forbidden = await labelled("alice", asked(new HostError("forbidden", "no", 403)));
    assert.deepEqual([forbidden.granted, forbidden.lasting], [false, true]);
  });

  /** The state after a refresh from `comments`, and what the reader makes of it with the role now. */
  async function commanded(comments: Comment[], atRefresh: boolean | Error, now = atRefresh) {
    const store = new MemoryCommandConsentStore();
    const shared = { ...ctx, policy: command, threadKeyOf: () => THREAD };
    const role = asked(atRefresh);
    const listComments = () => Promise.resolve(comments);
    const { optInByRole } = role;
    await refreshCommandConsent({ ...shared, store, listComments, optInByRole }, ref);
    const read = createConsentReader({
      stopsOf: noStops,
      ...{ ...shared, commandStore: store, optInByRole: asked(now).optInByRole },
      getPr: () => Promise.resolve(pull()),
    });
    return { granted: (await read(ref)).granted, about: role.about };
  }
  const byCarol = (body: string): Comment => ({ ...comment("carol", body), author: CAROL });

  it("takes the command of such an account, for as long as it has the role", async () => {
    const twice = [byCarol("bot:on"), byCarol("just a word"), byCarol("bot:on")];
    assert.deepEqual(await commanded(twice, true), { granted: true, about: ["3001"] });
    assert.deepEqual(await commanded(twice, false), { granted: false, about: ["3001"] });
    assert.equal((await commanded(twice, true, false)).granted, false);
    assert.equal((await commanded([...twice, byCarol("bot:off")], true)).granted, false);
  });

  it("takes no `on` that an account without the role changed", async () => {
    const mallory = actor("mallory");
    const on = { ...byCarol("bot:on"), edited: true };
    const only = (_repo: unknown, { id }: { id: string }) => Promise.resolve(id === CAROL.id);
    for (const [lastEditor, state] of [
      [mallory, undefined],
      [CAROL, "on"],
    ] as const) {
      const store = new MemoryCommandConsentStore();
      const listComments = () => Promise.resolve([{ ...on, lastEditor }]);
      const shared = { ...ctx, policy: command, threadKeyOf: () => THREAD, store };
      const record = await refreshCommandConsent(
        { ...shared, listComments, optInByRole: only },
        ref,
      );
      assert.equal(record?.state, state);
    }
  });

  it("lets such an account take its own `off` back while it has the role", async () => {
    const on = { ...comment("alice", "bot:on"), createdAt: "2026-01-01T00:00:00Z" };
    const off = { ...byCarol("bot:off"), createdAt: "2026-01-01T01:00:00Z" };
    const takenBack = { ...off, body: "never mind", edited: true, lastEditor: CAROL };
    const store = new MemoryCommandConsentStore();
    const shared = { ...ctx, policy: command, threadKeyOf: () => THREAD, store };
    const after = async (comments: Comment[], role: boolean | Error) => {
      const listComments = () => Promise.resolve(comments);
      const { optInByRole } = asked(role);
      return (await refreshCommandConsent({ ...shared, listComments, optInByRole }, ref))?.state;
    };
    const gone = new HostError("not_found", "no such account", 404);
    assert.equal(await after([on, off], true), "off");
    assert.equal(await after([on, takenBack], false), "off");
    assert.equal(await after([on, takenBack], gone), "off");
    assert.equal(await after([on, takenBack], true), "on");
  });

  it("finds the off that stands, and is unsure where a role that cannot be read decides", async () => {
    const at = (made: Comment, hour: number): Comment => ({
      ...{ ...made, id: `c${String(hour)}`, createdAt: `2026-01-01T0${String(hour)}:00:00Z` },
    });
    const on = [comment("alice", "bot:on"), byCarol("bot:on")] as const;
    const off = [comment("alice", "bot:off"), byCarol("bot:off")] as const;
    const down = new HostError("transient", "bad gateway", 502);
    const gone = new HostError("not_found", "no such account", 404);
    const cases: readonly [Comment, Comment, boolean | Error, boolean | null][] = [
      // Whoever says it last decides, with or without a list.
      [on[0], off[1], true, false],
      [off[0], on[1], true, null],
      [on[0], off[1], false, null],
      [off[0], on[1], false, false],
      // Unread: the off counts, the on does not.
      [on[0], off[1], down, true],
      [on[0], off[1], gone, true],
      [off[0], on[1], down, true],
      [off[1], on[1], down, true],
      // A listed person's word decides here, whatever the role of the other is.
      [off[1], on[0], down, null],
      [on[1], off[0], down, false],
    ];
    for (const [first, second, role, expected] of cases) {
      const { optInByRole } = asked(role);
      const comments = [at(first, 1), at(second, 2)];
      const found = await standingOff({ ...ctx, optInByRole }, command, ref, THREAD, comments);
      const what = `${first.author.login} ${first.body}, ${second.author.login} ${second.body}`;
      assert.equal(found === null ? null : found.unsure, expected, what);
      if (found !== null) assert.equal(found.comment.body, "bot:off", what);
    }
  });

  it("an account that cannot be read blocks nobody's opt-in, but its opt-out keeps consent closed", async () => {
    const gone = new HostError("not_found", "no such account", 404);
    const on = [comment("alice", "bot:on"), byCarol("bot:on")];
    assert.equal((await commanded(on, gone)).granted, true);
    await assert.rejects(commanded([...on, byCarol("bot:off")], gone), HostError);
    const passing = new HostError("transient", "bad gateway", 502);
    await assert.rejects(commanded(on, passing), HostError);
  });
});

describe("refreshCommandConsent", () => {
  function setup(listComments: () => Promise<Comment[]>, policy: ConsentPolicy = command) {
    const store = new MemoryCommandConsentStore();
    const deps = { ...ctx, policy, store, listComments, threadKeyOf: () => THREAD };
    return { store, deps };
  }

  it("stores the derived state and clears the stale mark", async () => {
    const on = comment("alice", "bot:on");
    const { store, deps } = setup(() => Promise.resolve([comment("mallory", "bot:on"), on]));
    const record = await refreshCommandConsent(deps, ref);
    assert.equal(record?.commentId, on.id);
    assert.deepEqual(await store.get(THREAD), { record, stale: false });
    const writes = store.calls.filter((call) => !call.startsWith("get "));
    assert.deepEqual(writes, [`markStale ${THREAD}`, `set ${THREAD}`]);
    assert.equal(store.calls[0], `markStale ${THREAD}`, "closed before anything is read");
  });

  it("leaves consent closed when the comments cannot be read", async () => {
    const { store, deps } = setup(() => Promise.reject(new HostError("truncated", "too many")));
    await store.set(THREAD, onRecord, await store.markStale(THREAD));
    await assert.rejects(refreshCommandConsent(deps, ref), HostError);
    assert.equal((await store.get(THREAD)).stale, true);

    const { getPr } = forge(pull());
    const read = createConsentReader({
      ...ctx,
      policy: command,
      getPr,
      threadKeyOf: () => THREAD,
      commandStore: store,
      stopsOf: noStops,
    });
    assert.equal((await read(ref)).granted, false);
  });

  it("stores nothing and asks for a retry when a newer refresh began while it read", async () => {
    let overtake: () => Promise<void> = () => Promise.resolve();
    const { store, deps } = setup(async () => {
      await overtake();
      return [comment("alice", "bot:on")];
    });
    overtake = async () => {
      overtake = () => Promise.resolve();
      await store.set(THREAD, null, await store.markStale(THREAD));
    };
    await assert.rejects(refreshCommandConsent(deps, ref), { retryClass: "transient" });
    assert.deepEqual(await store.get(THREAD), { record: null, stale: false });
  });

  it("an off on record outlives its comment, unless a trusted account changed the comment", async () => {
    const on = comment("alice", "bot:on");
    const off = comment("bob", "bot:off");
    const gone = { ...off, body: "never mind", edited: true };
    const mallory = comment("mallory", "x").author;
    const table: [string, Comment[], "on" | "off"][] = [
      ["deleted", [on], "off"],
      ["changed by a stranger", [on, { ...gone, lastEditor: mallory }], "off"],
      ["changed, and no editor is named", [on, { ...gone, lastEditor: null }], "off"],
      ["changed by its author", [on, { ...gone, lastEditor: off.author }], "on"],
      ["deleted, and a newer on", [on, comment("alice", "bot:on")], "on"],
    ];
    for (const [name, after, state] of table) {
      let comments = [on, off];
      const { deps } = setup(() => Promise.resolve(comments));
      const log = new MemoryLogger();
      assert.equal((await refreshCommandConsent({ ...deps, log }, ref))?.state, "off");
      comments = after;
      // Twice: what was kept once is kept again.
      await refreshCommandConsent({ ...deps, log }, ref);
      assert.equal((await refreshCommandConsent({ ...deps, log }, ref))?.state, state, name);
      assert.equal(log.names().includes("consent.off-kept"), state === "off", name);
    }
  });

  it("logs why an on did not count, without its text", async () => {
    const on = { ...comment("alice", "bot:on"), minimized: true };
    const { deps } = setup(() => Promise.resolve([on]));
    const log = new MemoryLogger();
    assert.equal(await refreshCommandConsent({ ...deps, log }, ref), null);
    assert.deepEqual(log.events, [
      { name: "consent.on-refused", fields: { comment: on.id, reason: "hidden" } },
    ]);
  });

  it("does nothing under another policy", async () => {
    const { store, deps } = setup(() => Promise.reject(new Error("must not be called")), label);
    assert.equal(await refreshCommandConsent(deps, ref), null);
    assert.deepEqual(store.calls, []);
  });
});
