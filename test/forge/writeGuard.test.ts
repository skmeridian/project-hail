import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LeaseLostError, TransientError } from "../../src/core/types.js";
import type { EffectStore, OnceOptions, OnceResult } from "../../src/core/types.js";
import {
  WOULD_TEXT_LIMIT,
  WriteModeChangedError,
  WriteRefusedError,
  guardWrites,
  isShadowId,
  isShadowed,
  leaveQueueAfterStop,
  onceWhenLive,
  pinWriteMode,
  pinWriteModeNow,
  sendWhenLive,
  writeModeOf,
} from "../../src/forge/writeGuard.js";
import type { WriteMode } from "../../src/forge/writeGuard.js";
import { FORGE_METHOD_ACCESS } from "../../src/forge/writeOps.js";
import { withSendCheck } from "../../src/util/sendCheck.js";
import { WRITE_OPS } from "../fakes/codeHost/world.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryEffectLedger } from "../fakes/memoryEffectLedger.js";
import { CALLS, OPS, setup } from "./support/writeCalls.js";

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
    it(`live: ${op} is not sent by a job that lost its lease`, async () => {
      const { fake, host, world } = setup("live");
      const lost = (): Promise<void> => Promise.reject(new LeaseLostError());
      await assert.rejects(
        withSendCheck(lost, () => CALLS[op](host, world)),
        LeaseLostError,
      );
      assert.deepEqual(fake.writes(), []);
    });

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

  it("asks for the lease before each write, then for the mode, and not in shadow", async () => {
    let asked = 0;
    let mode: WriteMode = "live";
    const fake = new FakeCodeHost();
    const pr = fake.addPr({}).ref;
    const host = guardWrites(fake, () => mode, { log: new MemoryLogger() });
    const post = () => host.comments.post({ kind: "pr", ...pr }, "A notice");
    const check = (): Promise<void> => {
      asked += 1;
      if (asked === 3) mode = "shadow";
      return Promise.resolve();
    };
    await withSendCheck(check, async () => {
      await post();
      await post();
      assert.equal(fake.writes().length, 2);
      // The mode leaves live while the lease is read: the third write is held back.
      assert.ok(isShadowed(await post()));
      await post();
    });
    assert.equal(asked, 3);
    assert.equal(fake.writes().length, 2);
  });

  it("holds a write back that was shadow when it began, also when the mode turns live", async () => {
    const modes: WriteMode[] = ["shadow", "live"];
    const fake = new FakeCodeHost();
    const pr = fake.addPr({}).ref;
    const host = guardWrites(fake, () => modes.shift() ?? "live", { log: new MemoryLogger() });
    await host.comments.post({ kind: "pr", ...pr }, "A notice");
    assert.deepEqual(fake.writes(), []);
  });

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

  it("shadow makes the same ledger transition as live, flagged, and the write still happens once live", async () => {
    let mode: WriteMode = "shadow";
    const { fake, host, world } = setup(() => mode);
    const effects = new MemoryEffectLedger({ now: () => new Date("2026-03-01T00:00:00Z") });
    const post = (): Promise<unknown> => host.comments.post({ kind: "pr", ...world.pr }, "Stopped");
    const target = { host, repo: world.repo, effects };
    const row = (key: string): Promise<unknown> =>
      effects
        .get(effect.threadKey, effect.kind, key)
        .then((found) => (found === null ? null : [found.state, found.head, found.detail]));
    const options = { head: world.head };

    assert.deepEqual(await onceWhenLive(target, effect, post, options), {
      ran: false,
      shadowed: true,
    });
    // Recorded as done, bound to the head, flagged, and with no id of anything on the forge.
    assert.deepEqual(await row(effect.key), ["confirmed", world.head, { shadow: true }]);
    assert.deepEqual(fake.writes(), []);
    // A repeat in shadow is answered as already done, exactly as it would be live.
    assert.deepEqual(await onceWhenLive(target, effect, post, options), {
      ran: false,
      state: "confirmed",
    });
    assert.deepEqual(fake.writes(), []);

    // A shadow row never stands for a real write: live runs it once, under its own key.
    mode = "live";
    assert.equal((await onceWhenLive(target, effect, post, options)).ran, true);
    assert.equal(fake.writes().length, 1);
    assert.deepEqual(await onceWhenLive(target, effect, post, options), {
      ran: false,
      state: "confirmed",
    });
    assert.equal(fake.writes().length, 1);
    const live = await effects.get(effect.threadKey, effect.kind, `${effect.key}:live`);
    assert.equal(live?.state, "confirmed");
    assert.notEqual(live?.detail?.["shadow"], true);
    // An effect first made live keeps its plain key.
    const other = { ...effect, key: "stop:def" };
    assert.equal((await onceWhenLive(target, other, post, options)).ran, true);
    assert.equal((await effects.get(other.threadKey, other.kind, other.key))?.state, "confirmed");
  });

  it("a live attempt of unknown outcome found in shadow is settled by a read, never made a shadow row", async () => {
    let mode: WriteMode = "live";
    const { fake, host, world } = setup(() => mode);
    const effects = new MemoryEffectLedger({ now: () => new Date("2026-03-01T00:00:00Z") });
    const target = { host, repo: world.repo, effects };
    const state = async (): Promise<unknown> => {
      const row = await effects.get(effect.threadKey, effect.kind, effect.key);
      return row === null ? null : [row.state, row.detail?.["shadow"] ?? false];
    };
    const post = async (): Promise<unknown> => {
      const posted = await host.comments.post({ kind: "pr", ...world.pr }, "Stopped");
      if (mode === "live") throw new Error("connection lost after sending");
      return posted;
    };
    await assert.rejects(onceWhenLive(target, effect, post), /connection lost/u);
    assert.equal(fake.writes().length, 1);

    mode = "shadow";
    // Without a probe nobody knows: it stays attempted.
    assert.deepEqual(await onceWhenLive(target, effect, post), { ran: false, state: "attempted" });
    assert.deepEqual(await state(), ["attempted", false]);
    const probe = (): Promise<{ happened: boolean }> =>
      Promise.resolve({ happened: fake.writes().length > 0 });
    const options = { probe } as OnceOptions<unknown>;
    assert.deepEqual(await onceWhenLive(target, effect, post, options), {
      ran: false,
      state: "confirmed",
    });
    assert.deepEqual(await state(), ["confirmed", false]);

    mode = "live";
    assert.deepEqual(await onceWhenLive(target, effect, post, options), {
      ran: false,
      state: "confirmed",
    });
    assert.equal(fake.writes().length, 1, "the write was sent once in all");

    // Proved absent: recorded as a shadow row, and sent for real once live.
    const absent = { ...effect, key: "stop:absent" };
    await effects.reserve(absent.threadKey, absent.kind, absent.key);
    await effects.markAttempted(absent.threadKey, absent.kind, absent.key);
    mode = "shadow";
    const none = { probe: () => Promise.resolve({ happened: false as const }) };
    const quiet = (): Promise<unknown> => host.comments.post({ kind: "pr", ...world.pr }, "Again");
    assert.deepEqual(await onceWhenLive(target, absent, quiet, none), {
      ran: false,
      shadowed: true,
    });
    mode = "live";
    assert.equal((await onceWhenLive(target, absent, quiet, none)).ran, true);
    assert.equal(fake.writes().length, 2);
  });

  it("a mode that flips to shadow while the write runs neither loses it nor sends it twice", async () => {
    let mode: WriteMode = "live";
    const { fake, host, world } = setup(() => mode);
    const effects = new MemoryEffectLedger({ now: () => new Date("2026-03-01T00:00:00Z") });
    const target = { host, repo: world.repo, effects };
    const post = (): Promise<unknown> => host.comments.post({ kind: "pr", ...world.pr }, "Stopped");
    const options = {
      probe: () => Promise.resolve({ happened: fake.writes().length > 0 }),
    } as OnceOptions<unknown>;

    // Before the request: the stand-in proves nothing was sent.
    const before = await onceWhenLive(target, effect, () => ((mode = "shadow"), post()), options);
    assert.deepEqual(before, { ran: false, shadowed: true });
    assert.equal(fake.writes().length, 0);
    mode = "live";
    assert.equal((await onceWhenLive(target, effect, post, options)).ran, true);
    assert.equal(fake.writes().length, 1);

    // After the request: the outcome is settled by a read on the retry, in either mode.
    const late = { ...effect, key: "stop:late" };
    const flipAfter = async (): Promise<unknown> => {
      const posted = await post();
      mode = "shadow";
      return posted;
    };
    await assert.rejects(onceWhenLive(target, late, flipAfter, options), TransientError);
    assert.equal(fake.writes().length, 2);
    assert.equal((await onceWhenLive(target, late, post, options)).ran, false);
    mode = "live";
    assert.deepEqual(await onceWhenLive(target, late, post, options), {
      ran: false,
      state: "confirmed",
    });
    assert.equal(fake.writes().length, 2, "sent once although the mode changed twice");

    // From shadow to live while it runs: the write may have gone out, so it is not a shadow row.
    mode = "shadow";
    const early = { ...effect, key: "stop:early" };
    const goLive = (): Promise<unknown> => ((mode = "live"), post());
    await assert.rejects(onceWhenLive(target, early, goLive, options), TransientError);
    assert.equal(fake.writes().length, 3);
    assert.equal((await onceWhenLive(target, early, post, options)).ran, false);
    assert.equal(fake.writes().length, 3);

    // A failure in shadow sent nothing and leaves nothing to settle.
    mode = "shadow";
    const failing = { ...effect, key: "stop:failing" };
    const fail = (): Promise<unknown> => Promise.reject(new Error("unreadable"));
    await assert.rejects(onceWhenLive(target, failing, fail), /unreadable/u);
    assert.equal(await effects.get(failing.threadKey, failing.kind, failing.key), null);
  });

  it("records nothing in shadow with a store that cannot tell a shadow row from a real one", async () => {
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

describe("leaveQueueAfterStop", () => {
  const made = {
    threadKey: "octo-org/widgets#1",
    kind: "merge",
    key: "c1",
    state: "confirmed",
    head: "c1",
    detail: { mode: "queue", state: "requested" },
    updatedAt: new Date(0),
  } as const;
  const scene = (mode: WriteMode) => {
    const { fake, host, log } = setup(mode);
    const pr = fake.addPr().ref;
    const row = { ...made, threadKey: `octo-org/widgets#${String(pr.number)}` };
    return { fake, host, log, pr, row };
  };

  it("sends the one removal in live and in shadow mode, and logs it", async () => {
    for (const mode of ["live", "shadow"] as const) {
      const { fake, host, log, pr, row } = scene(mode);
      await leaveQueueAfterStop(host, pr, row, "no-consent");
      assert.deepEqual(
        fake.writes().map((call) => call.op),
        ["mergeQueue.dequeue"],
      );
      assert.deepEqual(log.names(), ["effect.after_stop"]);
    }
  });

  it("refuses an unguarded host, writes that are off, and any row that is not Hail's live request", async () => {
    const off = scene("off");
    await assert.rejects(
      leaveQueueAfterStop(off.host, off.pr, off.row, "shadow"),
      WriteRefusedError,
    );
    const { fake, host, pr, row } = scene("shadow");
    await assert.rejects(leaveQueueAfterStop(fake, pr, row, "shadow"), WriteRefusedError);
    for (const wrong of [
      { state: "attempted" as const },
      { detail: null },
      { detail: { ...row.detail, shadow: true } },
      { detail: { ...row.detail, state: "merged" } },
      { detail: { ...row.detail, mode: "direct" } },
      { threadKey: `octo-org/widgets#${String(pr.number + 1)}` },
      { threadKey: `octo-org/gadgets#${String(pr.number)}` },
    ]) {
      const refused = leaveQueueAfterStop(host, pr, { ...row, ...wrong }, "shadow");
      await assert.rejects(refused, WriteRefusedError, JSON.stringify(wrong));
    }
    assert.deepEqual([...fake.writes(), ...off.fake.writes()], []);
  });
});

describe("pinWriteMode", () => {
  const lease = { jobId: "1", workerId: "host-a:1:g1", attempt: 1 };
  const effect = { threadKey: "octo-org/widgets#1", kind: "test", key: "k1" };

  function pinned(from: WriteMode) {
    const { fake, world } = setup("live");
    const log = new MemoryLogger();
    const now = { mode: from };
    const host = guardWrites(fake, () => now.mode, { log });
    const effects = new MemoryEffectLedger({ now: () => new Date("2026-03-01T00:00:00Z") });
    return { fake, world, log, now, effects, base: host, ...pinWriteMode(host, world.repo) };
  }

  for (const from of ["live", "shadow", "off"] as const) {
    for (const to of ["live", "shadow", "off"] as const) {
      if (from === to) continue;
      it(`${from}, now ${to}: every write is refused as transient and the mode cannot be read anew`, async () => {
        const p = pinned(from);
        assert.deepEqual([p.mode, p.changed()], [from, false]);
        p.now.mode = to;
        assert.equal(p.changed(), true);
        for (const op of OPS) {
          await assert.rejects(CALLS[op](p.host, p.world), WriteModeChangedError, op);
        }
        assert.deepEqual(p.fake.writes(), []);
        assert.throws(() => writeModeOf(p.host, p.world.repo), WriteModeChangedError);
        assert.equal(writeModeOf(p.base, p.world.repo), to, "the host itself is not pinned");
        p.now.mode = from;
        assert.equal(writeModeOf(p.host, p.world.repo), from);
      });
    }
  }

  it("pins one repository only, and an unguarded host stays off", () => {
    const p = pinned("shadow");
    p.now.mode = "live";
    const other = { ...p.world.repo, slug: "octo-org/gears" };
    assert.equal(writeModeOf(p.host, other), "live");
    const bare = pinWriteMode(p.fake, p.world.repo);
    assert.deepEqual([bare.host, bare.mode, bare.changed()], [p.fake, "off", false]);
  });

  it("frees an effect the change stopped before anything was sent", async () => {
    const p = pinned("live");
    const target = { host: p.host, repo: p.world.repo, effects: p.effects };
    const run = onceWhenLive(
      target,
      effect,
      async () => {
        p.now.mode = "shadow";
        await CALLS["comments.post"](p.host, p.world);
      },
      { lease },
    );
    await assert.rejects(run, WriteModeChangedError);
    assert.equal(await p.effects.get(effect.threadKey, effect.kind, effect.key), null);
  });

  it("keeps an effect open when one of its writes was sent before the change", async () => {
    const p = pinned("live");
    const target = { host: p.host, repo: p.world.repo, effects: p.effects };
    const run = onceWhenLive(
      target,
      effect,
      async () => {
        await CALLS["comments.post"](p.host, p.world);
        p.now.mode = "shadow";
        await CALLS["comments.post"](p.host, p.world);
      },
      { lease },
    );
    await assert.rejects(run, WriteModeChangedError);
    assert.equal(p.fake.writes().length, 1);
    const row = await p.effects.get(effect.threadKey, effect.kind, effect.key);
    assert.equal(row?.state, "attempted", "settled by reading, never sent again blind");
  });

  it("records a write held back just before the change as held back, and stops", async () => {
    const p = pinned("shadow");
    const target = { host: p.host, repo: p.world.repo, effects: p.effects };
    const run = onceWhenLive(
      target,
      effect,
      async () => {
        await CALLS["comments.post"](p.host, p.world);
        p.now.mode = "live";
      },
      { lease },
    );
    await assert.rejects(run, WriteModeChangedError);
    assert.deepEqual(p.fake.writes(), []);
    const row = await p.effects.get(effect.threadKey, effect.kind, effect.key);
    assert.deepEqual([row?.state, row?.detail], ["confirmed", { shadow: true }]);
  });
});

describe("the recorded write mode", () => {
  type Recorded = () => Promise<WriteMode>;
  const push = { op: "git.push", target: "octo-org/widgets@feature/x", detail: {} };

  function recording(mode: WriteMode | (() => WriteMode), recorded: Recorded) {
    const { fake, world } = setup("live");
    const log = new MemoryLogger();
    const decide = typeof mode === "function" ? mode : (): WriteMode => mode;
    return { fake, world, log, host: guardWrites(fake, decide, { log, recorded }) };
  }

  const refusals: Readonly<Record<string, Recorded>> = {
    "recorded-mode-stricter": () => Promise.resolve("shadow"),
    "recorded-mode-unreadable": () => Promise.reject(new Error("connection lost")),
  };
  for (const [reason, recorded] of Object.entries(refusals)) {
    it(`${reason}: no write and no push is sent, also through a pinned host`, async () => {
      const p = recording("live", recorded);
      const pinned = pinWriteMode(p.host, p.world.repo);
      for (const host of [p.host, pinned.host]) {
        for (const op of OPS) {
          await assert.rejects(CALLS[op](host, p.world), WriteModeChangedError, op);
        }
        const send = (): Promise<never> => Promise.reject(new Error("was sent"));
        await assert.rejects(sendWhenLive(host, p.world.repo, push, send), WriteModeChangedError);
      }
      assert.deepEqual(p.fake.writes(), []);
      const reasons = p.log.events.map((event) => event.fields["reason"]);
      assert.deepEqual([...new Set(reasons)], [reason]);
    });
  }

  it("pinWriteModeNow pins the stricter of the own and the recorded mode", async () => {
    for (const [own, recorded, pinned] of [
      ["live", "live", "live"],
      ["live", "shadow", "shadow"],
      ["live", "off", "off"],
      ["shadow", "live", "shadow"],
      ["shadow", "off", "off"],
      ["off", "shadow", "off"],
    ] as const) {
      const p = recording(own, () => Promise.resolve(recorded));
      const job = await pinWriteModeNow(p.host, p.world.repo);
      assert.deepEqual([job.mode, job.changed()], [pinned, false], `${own}, ${recorded}`);
      assert.equal(writeModeOf(job.host, p.world.repo), pinned);
    }
  });

  it("an unreadable record stops a live job as transient and not one that sends nothing", async () => {
    const lost = (): Promise<never> => Promise.reject(new Error("connection lost"));
    const live = recording("live", lost);
    await assert.rejects(pinWriteModeNow(live.host, live.world.repo), WriteModeChangedError);
    const shadow = recording("shadow", lost);
    assert.equal((await pinWriteModeNow(shadow.host, shadow.world.repo)).mode, "shadow");
  });

  it("lets Hail's own queue entry go in shadow mode, and not once a newer process said off", async () => {
    const lost = (): Promise<never> => Promise.reject(new Error("connection lost"));
    const says = (mode: WriteMode) => () => Promise.resolve(mode);
    for (const own of ["live", "shadow"] as const) {
      for (const [recorded, sent] of [
        [says("live"), 1],
        [says("shadow"), 1],
        [says("off"), 0],
        [lost, 0],
      ] as const) {
        const p = recording(own, recorded);
        const pr = p.fake.addPr().ref;
        const row = {
          ...{ threadKey: `octo-org/widgets#${String(pr.number)}`, kind: "merge", key: "c1" },
          ...{ state: "confirmed" as const, head: "c1", updatedAt: new Date(0) },
          detail: { mode: "queue", state: "requested" },
        };
        const before = p.fake.writes().length;
        const left = leaveQueueAfterStop(p.host, pr, row, "kill-switch");
        await (sent === 1 ? left : assert.rejects(left, WriteModeChangedError));
        assert.equal(p.fake.writes().length - before, sent);
        assert.equal(p.log.names().includes("effect.after_stop"), sent === 1);
      }
    }
  });

  it("frees the effect of a refused write, so it is done once the repository is live", async () => {
    const p = recording("live", () => Promise.resolve("off"));
    const effects = new MemoryEffectLedger({ now: () => new Date("2026-03-01T00:00:00Z") });
    const { host } = pinWriteMode(p.host, p.world.repo);
    const effect = { threadKey: "octo-org/widgets#1", kind: "notice", key: "k" };
    const run = onceWhenLive({ host, repo: p.world.repo, effects }, effect, () =>
      CALLS["comments.post"](host, p.world),
    );
    await assert.rejects(run, WriteModeChangedError);
    assert.equal(await effects.get(effect.threadKey, effect.kind, effect.key), null);
  });

  it("never makes a stricter configuration looser, and is not asked for a write that is held back", async () => {
    let asked = 0;
    const p = recording("shadow", () => {
      asked += 1;
      return Promise.resolve("live");
    });
    await CALLS["comments.post"](p.host, p.world);
    assert.deepEqual([p.fake.writes().length, asked], [0, 0]);
  });

  it("asks the configuration again after the record was read", async () => {
    const now: { mode: WriteMode } = { mode: "live" };
    const p = recording(
      () => now.mode,
      () => {
        now.mode = "off";
        return Promise.resolve("live");
      },
    );
    await assert.rejects(CALLS["comments.post"](p.host, p.world), WriteRefusedError);
    assert.deepEqual(p.fake.writes(), []);
  });
});
