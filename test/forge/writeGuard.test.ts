import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EffectStore, OnceResult } from "../../src/core/types.js";
import type { CodeHost, PrRef, RepoRef } from "../../src/forge/types.js";
import {
  WOULD_TEXT_LIMIT,
  WriteRefusedError,
  guardWrites,
  isShadowId,
  isShadowed,
  onceWhenLive,
  writeModeOf,
} from "../../src/forge/writeGuard.js";
import type { WouldEffect, WriteMode } from "../../src/forge/writeGuard.js";
import { FORGE_METHOD_ACCESS } from "../../src/forge/writeOps.js";
import type { ServiceKey, WriteMethod } from "../../src/forge/writeOps.js";
import { WRITE_OPS } from "../fakes/codeHost/world.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";

/** `<service>.<method>` for every write the forge contract has, derived from the guard's own table. */
type WriteOp = { [S in ServiceKey]: `${S}.${WriteMethod<S> & string}` }[ServiceKey];

interface World {
  readonly repo: RepoRef;
  readonly pr: PrRef;
  readonly head: string;
  readonly threadId: string;
  readonly issue: PrRef;
}

/** Fails loudly when the fake lacks an optional member a test needs. */
function need<T>(value: T | undefined): T {
  assert.ok(value !== undefined, "the fake offers every optional member");
  return value;
}

/** Stands in for an optional method the fake should have offered. */
const absent = (): Promise<never> => Promise.reject(new Error("the fake lacks this member"));

/**
 * One valid call per write method. The `Record<WriteOp, ...>` type is the
 * compile-time half of the exhaustiveness check: a write added to the forge
 * contract must be classified in `FORGE_METHOD_ACCESS` (or the source does not
 * compile) and must then get a call here (or this file does not compile).
 */
const CALLS: Record<WriteOp, (host: CodeHost, world: World) => Promise<unknown>> = {
  "prs.create": (host, w) =>
    host.prs.create(w.repo, { head: "feature/old", base: "main", title: "Add", body: "Text" }),
  "prs.update": (host, w) => host.prs.update(w.pr, { title: "Renamed" }),
  "prs.setDraft": (host, w) => host.prs.setDraft(w.pr, true),
  "prs.merge": (host, w) => host.prs.merge(w.pr, { method: "squash", expectedHead: w.head }),
  "comments.post": (host, w) => host.comments.post({ kind: "pr", ...w.pr }, "A notice"),
  "reviews.approve": (host, w) => host.reviews.approve(w.pr, "Fine", { expectedHead: w.head }),
  "reviews.requestReview": (host, w) => host.reviews.requestReview?.(w.pr, ["bob"]) ?? absent(),
  "threads.reply": (host, w) => host.threads.reply(w.pr, w.threadId, "Done"),
  "threads.setResolved": (host, w) =>
    host.threads.setResolved?.(w.pr, w.threadId, true) ?? absent(),
  "repo.deleteBranch": (host, w) => host.repo.deleteBranch(w.repo, "feature/old"),
  "labels.add": (host, w) => need(host.labels).add({ kind: "pr", ...w.pr }, ["hail"]),
  "labels.remove": (host, w) => need(host.labels).remove({ kind: "pr", ...w.pr }, ["hail"]),
  "labels.ensure": (host, w) => need(host.labels).ensure(w.repo, { name: "hail", color: "aaaaaa" }),
  "issues.create": (host, w) => need(host.issues).create(w.repo, { title: "Idea", body: "Text" }),
  "issues.update": (host, w) => need(host.issues).update(w.issue, { state: "closed" }),
  "branchSync.updateFromBase": (host, w) => need(host.branchSync).updateFromBase(w.pr, w.head),
  "ciReruns.rerun": (host, w) => need(host.ciReruns).rerun(w.repo, "run-1"),
  "mergeQueue.enqueue": (host, w) => need(host.mergeQueue).enqueue(w.pr, w.head),
  "mergeQueue.dequeue": (host, w) => need(host.mergeQueue).dequeue(w.pr),
};
const OPS = Object.keys(CALLS) as WriteOp[];

function setup(mode: WriteMode | (() => WriteMode)): {
  fake: FakeCodeHost;
  host: CodeHost;
  log: MemoryLogger;
  sunk: WouldEffect[];
  world: World;
} {
  const fake = new FakeCodeHost();
  const repo = fake.addRepo("octo-org/widgets");
  const pr = fake.addPr();
  const thread = fake.addThread(pr.ref);
  const issue = fake.addIssue();
  fake.setBranch(repo, "feature/old", "b".repeat(40));
  fake.setBranch(repo, "main", "c".repeat(40));
  fake.enableMergeQueue(repo, pr.baseBranch);
  fake.addPipeline(repo, {
    id: "run-1",
    key: "ci",
    ref: pr.headBranch,
    headSha: pr.headSha,
    status: "completed",
    conclusion: "failure",
  });
  fake.clearCalls();
  const log = new MemoryLogger();
  const sunk: WouldEffect[] = [];
  const decide = typeof mode === "function" ? mode : (): WriteMode => mode;
  const host = guardWrites(fake, decide, {
    log,
    effects: { would: (effect) => void sunk.push(effect) },
    clock: { now: () => new Date("2026-03-01T00:00:00Z") },
  });
  const world = { repo, pr: pr.ref, head: pr.headSha, threadId: thread.id, issue: issue.ref };
  return { fake, host, log, sunk, world };
}

describe("guardWrites", () => {
  it("lists exactly the writes the fake treats as writes", () => {
    const fromTable = Object.entries(FORGE_METHOD_ACCESS).flatMap(([service, methods]) =>
      Object.entries(methods)
        .filter(([, access]) => access === "write")
        .map(([method]) => `${service}.${method}`),
    );
    assert.deepEqual(fromTable.sort(), [...WRITE_OPS].sort());
    assert.deepEqual([...OPS].sort(), [...WRITE_OPS].sort());
  });

  for (const op of OPS) {
    it(`shadow: ${op} is logged and not sent`, async () => {
      const { fake, host, log, sunk, world } = setup("shadow");
      const result = await CALLS[op](host, world);
      assert.deepEqual(fake.writes(), []);
      assert.deepEqual(fake.callsTo(op), []);
      assert.deepEqual(log.names(), ["effect.would"]);
      assert.equal(log.events[0]?.fields["op"], op);
      assert.equal(log.events[0]?.fields["repo"], "octo-org/widgets");
      assert.equal(sunk.length, 1);
      if (typeof result === "object" && result !== null) assert.ok(isShadowed(result));
      else assert.ok(result === undefined || result === "exists");
    });

    it(`live: ${op} reaches the forge and is not logged as held back`, async () => {
      const { fake, host, log, world } = setup("live");
      const result = await CALLS[op](host, world);
      assert.equal(fake.callsTo(op).length, 1);
      assert.equal(fake.writes().length, 1);
      assert.deepEqual(log.names(), []);
      assert.equal(isShadowed(result), false);
    });

    it(`off: ${op} is refused`, async () => {
      const { fake, host, log, world } = setup("off");
      await assert.rejects(CALLS[op](host, world), (err) => {
        assert.ok(err instanceof WriteRefusedError);
        assert.equal(err.retryClass, "fatal");
        assert.equal(err.op, op);
        return true;
      });
      assert.deepEqual(fake.writes(), []);
      assert.deepEqual(log.names(), ["effect.refused"]);
    });
  }

  it("gives synthetic ids that cannot be mistaken for the forge's", async () => {
    const { host, world } = setup("shadow");
    const comment = await host.comments.post({ kind: "pr", ...world.pr }, "A notice");
    const created = await CALLS["prs.create"](host, world);
    assert.ok(isShadowId(comment.id));
    assert.equal(comment.createdAt, "2026-03-01T00:00:00.000Z");
    assert.ok(isShadowed(comment));
    assert.ok(isShadowed(created));
    assert.equal(isShadowId("1234"), false);
    assert.equal(isShadowed({ id: comment.id }), false);
  });

  it("passes reads through in every mode", async () => {
    for (const mode of ["shadow", "off", "live"] as const) {
      const { host, world, fake } = setup(mode);
      assert.equal((await host.prs.get(world.pr)).headSha, world.head);
      assert.deepEqual(await host.comments.list({ kind: "pr", ...world.pr }), []);
      assert.equal(host.identity.isSelf("alice"), fake.identity.isSelf("alice"));
      assert.equal(host.repo.cloneUrl(world.repo), fake.repo.cloneUrl(world.repo));
      assert.equal(host.forgeId, fake.forgeId);
      assert.equal(host.capabilities, fake.capabilities);
    }
  });

  it("keeps an absent optional member absent", () => {
    const fake = new FakeCodeHost({
      capabilities: { threadResolve: false, labels: false, reviewerRequest: false },
      services: { ciReruns: false },
    });
    const host = guardWrites(fake, () => "shadow", { log: new MemoryLogger() });
    assert.ok(!("setResolved" in host.threads));
    assert.ok(!("requestReview" in host.reviews));
    assert.equal(host.labels, undefined);
    assert.equal(host.ciReruns, undefined);
    assert.notEqual(host.ci, undefined);
  });

  it("redacts and cuts what it logs", async () => {
    const { host, log, world } = setup("shadow");
    // Assembled at run time so no literal here has the format of a credential.
    const secret = ["gh", "p_"].join("") + "x9Yz".repeat(9);
    const body = `token ${secret} ${"long ".repeat(200)}`;
    await host.comments.post({ kind: "pr", ...world.pr }, body);
    const detail = log.events[0]?.fields["detail"];
    assert.ok(typeof detail === "object" && detail !== null && !Array.isArray(detail));
    const logged = (detail as Record<string, unknown>)["body"];
    assert.ok(typeof logged === "string");
    assert.ok(!JSON.stringify(log.events).includes(secret));
    assert.ok(logged.startsWith("token [REDACTED:token] long"));
    assert.ok(logged.length < WOULD_TEXT_LIMIT + 40);
    assert.match(logged, /\(\+\d+ chars\)$/u);
  });

  it("decides per repository and per call", async () => {
    let mode: WriteMode = "shadow";
    const { fake, host, world } = setup(() => mode);
    await host.comments.post({ kind: "pr", ...world.pr }, "held back");
    mode = "live";
    await host.comments.post({ kind: "pr", ...world.pr }, "sent");
    assert.deepEqual(
      fake.peekComments({ kind: "pr", ...world.pr }).map((entry) => entry.body),
      ["sent"],
    );
  });

  it("fails closed when the mode cannot be decided or the sink fails", async () => {
    const undecided = setup(() => {
      throw new Error("config unreadable");
    });
    await assert.rejects(CALLS["prs.merge"](undecided.host, undecided.world), WriteRefusedError);
    assert.deepEqual(undecided.fake.writes(), []);
    assert.equal(writeModeOf(undecided.host, undecided.world.repo), "off");

    const fake = new FakeCodeHost();
    const pr = fake.addPr();
    const log = new MemoryLogger();
    const host = guardWrites(fake, () => "shadow", {
      log,
      effects: { would: () => Promise.reject(new Error("sink down")) },
    });
    await host.prs.setDraft(pr.ref, true);
    assert.deepEqual(fake.writes(), []);
    assert.deepEqual(log.names(), ["effect.would", "effect.would_unrecorded"]);
  });

  it("reports off for a host nobody wrapped", () => {
    const fake = new FakeCodeHost();
    assert.equal(writeModeOf(fake, fake.repoRef()), "off");
    const host = guardWrites(fake, () => "shadow", { log: new MemoryLogger() });
    assert.equal(writeModeOf(host, fake.repoRef()), "shadow");
  });
});

/** The smallest effect store that can tell "recorded" from "not recorded". */
function memoryEffects(): EffectStore & { readonly done: Set<string> } {
  const done = new Set<string>();
  const id = (threadKey: string, kind: string, key: string): string =>
    [threadKey, kind, key].join("|");
  return {
    done,
    async once<T>(
      threadKey: string,
      kind: string,
      key: string,
      fn: () => Promise<T>,
    ): Promise<OnceResult<T>> {
      if (done.has(id(threadKey, kind, key))) return { ran: false, state: "confirmed" };
      const value = await fn();
      done.add(id(threadKey, kind, key));
      return { ran: true, value };
    },
    has: (threadKey, kind, key) => Promise.resolve(done.has(id(threadKey, kind, key))),
    record: (threadKey, kind, key) => {
      const fresh = !done.has(id(threadKey, kind, key));
      done.add(id(threadKey, kind, key));
      return Promise.resolve(fresh);
    },
  };
}

describe("onceWhenLive", () => {
  const effect = { threadKey: "octo-org/widgets#1", kind: "notice", key: "stop:abc" };

  it("records nothing in shadow mode, so the effect still happens after going live", async () => {
    let mode: WriteMode = "shadow";
    const { fake, host, world } = setup(() => mode);
    const effects = memoryEffects();
    const post = (): Promise<unknown> => host.comments.post({ kind: "pr", ...world.pr }, "Stopped");
    const target = { host, repo: world.repo, effects };

    assert.deepEqual(await onceWhenLive(target, effect, post), { ran: false, shadowed: true });
    assert.equal(effects.done.size, 0);
    assert.deepEqual(fake.writes(), []);

    mode = "live";
    assert.equal((await onceWhenLive(target, effect, post)).ran, true);
    assert.equal(fake.writes().length, 1);
    assert.deepEqual(await onceWhenLive(target, effect, post), { ran: false, state: "confirmed" });
    mode = "shadow";
    assert.deepEqual(await onceWhenLive(target, effect, post), { ran: false, state: "confirmed" });
    assert.equal(fake.writes().length, 1);
  });

  it("refuses without running anything when writes are off or the host is unguarded", async () => {
    const { fake, host, world } = setup("off");
    const effects = memoryEffects();
    let ran = 0;
    const fn = (): Promise<void> => Promise.resolve(void (ran += 1));
    for (const candidate of [host, fake]) {
      await assert.rejects(
        onceWhenLive({ host: candidate, repo: world.repo, effects }, effect, fn),
        WriteRefusedError,
      );
    }
    assert.equal(ran, 0);
    assert.equal(effects.done.size, 0);
  });
});
