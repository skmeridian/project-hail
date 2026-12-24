import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, RateLimited } from "../../../src/forge/types.js";
import type { Comment, ConsentPolicy, PullRequest } from "../../../src/forge/types.js";
import { createConsentReader, refreshCommandConsent } from "../../../src/pipeline/consent/index.js";
import { withConsent } from "../../../src/pipeline/consent/index.js";
import { MemoryCommandConsentStore } from "../../fakes/commandConsentStore.js";
import { THREAD, comment, ctx, pull, ref } from "./support.js";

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

function reader(policy: ConsentPolicy, initial: PullRequest | Error) {
  const { state, getPr } = forge(initial);
  const store = new MemoryCommandConsentStore();
  const read = createConsentReader({
    ...ctx,
    policy,
    getPr,
    threadKeyOf: () => THREAD,
    commandStore: store,
  });
  return { state, store, read };
}

const onRecord = {
  threadKey: THREAD,
  state: "on",
  by: "alice",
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
    await store.set(THREAD, onRecord);
    assert.equal((await read(ref)).granted, true);
  });

  it("command: does not consult the store for an untrusted author", async () => {
    const { store, read } = reader(command, pull({ author: { login: "mallory" } }));
    await store.set(THREAD, onRecord);
    store.calls.length = 0;
    assert.equal((await read(ref)).reason, "author-untrusted");
    assert.deepEqual(store.calls, []);
  });

  it("command: fails closed on a store error, a stale entry and a missing store", async () => {
    const { store, read } = reader(command, pull());
    await store.set(THREAD, onRecord);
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
    });
    assert.equal((await noStore(ref)).granted, false);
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
    assert.deepEqual(store.calls.slice(0, 2), [`markStale ${THREAD}`, `set ${THREAD}`]);
  });

  it("leaves consent closed when the comments cannot be read", async () => {
    const { store, deps } = setup(() => Promise.reject(new HostError("truncated", "too many")));
    await store.set(THREAD, onRecord);
    await assert.rejects(refreshCommandConsent(deps, ref), HostError);
    assert.equal((await store.get(THREAD)).stale, true);

    const { getPr } = forge(pull());
    const read = createConsentReader({
      ...ctx,
      policy: command,
      getPr,
      threadKeyOf: () => THREAD,
      commandStore: store,
    });
    assert.equal((await read(ref)).granted, false);
  });

  it("does nothing under another policy", async () => {
    const { store, deps } = setup(() => Promise.reject(new Error("must not be called")), label);
    assert.equal(await refreshCommandConsent(deps, ref), null);
    assert.deepEqual(store.calls, []);
  });
});
