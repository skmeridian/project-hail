import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { CodeHost, GitCredentials, PushCredentials } from "../../src/forge/types.js";
import {
  WriteRefusedError,
  guardWrites,
  isShadowId,
  isShadowed,
  sendWhenLive,
} from "../../src/forge/writeGuard.js";
import type { WriteMode } from "../../src/forge/writeGuard.js";
import { FORGE_METHOD_ACCESS } from "../../src/forge/writeOps.js";
import { assertSummonContext, createSummonContext } from "../../src/reviewers/summonContext.js";
import type { SummonContext } from "../../src/reviewers/types.js";
import type { PushOutcome } from "../../src/workspace/types.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemorySummonRecord } from "../reviewers/helpers.js";
import type { Origin, TempRoot } from "../workspace/support/harness.js";
import { commitFiles, makeOrigin, makeTempRoot } from "../workspace/support/harness.js";
import type { HostRig } from "../workspace/support/rig.js";
import { makeHostRig } from "../workspace/support/rig.js";
import type { WriteOp } from "./support/writeCalls.js";
import { CALLS, OPS, setup } from "./support/writeCalls.js";

// Everything Hail can change on a forge, in one list: every write method of
// the forge contract, the git push, and the two actions a reviewer's summon
// context offers. Each is tried in shadow (nothing sent, `effect.would`
// logged) and with writes off (nothing sent, refused). A new outbound path
// belongs in this list, and the checks at the end fail when one appears in
// the source without going through the guard.

/** The outbound paths that are not `CodeHost` methods. */
const BEYOND_THE_HOST = ["git.push", "summon.postComment", "summon.requestReview"] as const;
type OutboundPath = WriteOp | (typeof BEYOND_THE_HOST)[number];

/** What one attempt did. */
interface Observed {
  /** How many writes reached the forge or the remote. */
  readonly sent: number;
  /** The names of the events the guard logged. */
  readonly logged: readonly string[];
  /** The `op` field of the first logged event. */
  readonly op: unknown;
  readonly result: unknown;
  readonly error: unknown;
}

const HEAD = "a".repeat(40);
const SRC = fileURLToPath(new URL("../../src", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

async function attempt(run: () => Promise<unknown>): Promise<{ result: unknown; error: unknown }> {
  try {
    return { result: await run(), error: undefined };
  } catch (error) {
    return { result: undefined, error };
  }
}

describe("every outbound path goes through the write guard", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let branchNo = 0;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    await origin.commit("main", { "src/a.txt": "one\n" }, "seed");
    rig = await makeHostRig(root, origin, "work");
  });
  after(async () => {
    await root.dispose();
  });

  /** Pushes one new commit through a host in `mode` and reports what left the machine. */
  const pushThrough = async (
    host: CodeHost,
    log: MemoryLogger,
    credentials?: GitCredentials,
  ): Promise<Observed> => {
    const name = `outbound-${String((branchNo += 1))}`;
    await origin.branch(name, "main");
    const sha = await origin.commit(name, { "src/topic.txt": "v1\n" }, `work on ${name}`);
    const lease = await rig.checkout(name, sha);
    try {
      await commitFiles(root.git, lease.workspace.path, { "src/topic.txt": "v2\n" }, "fix");
      root.exec.calls.length = 0;
      // The cast stands for a caller that ignores the type and passes a fetch credential.
      const auth = {
        url: origin.url,
        ...(credentials === undefined ? {} : { credentials: credentials as PushCredentials }),
      };
      const got = await attempt(() => rig.host.push(lease.workspace, { auth, host }));
      const remote = root.exec.calls.filter(
        (call) => call.args.includes("push") || call.args.includes("ls-remote"),
      );
      const after = await root.git.text(["rev-parse", `refs/heads/${name}`], { cwd: origin.url });
      return {
        sent: remote.length + (after === sha ? 0 : 1),
        logged: log.names(),
        op: log.events[0]?.fields["op"],
        ...got,
      };
    } finally {
      await lease.release();
    }
  };

  const guarded = (mode: WriteMode): { fake: FakeCodeHost; host: CodeHost; log: MemoryLogger } => {
    const fake = new FakeCodeHost();
    fake.addRepo("octo-org/widgets");
    const log = new MemoryLogger();
    return { fake, host: guardWrites(fake, () => mode, { log }), log };
  };

  const summonThrough = async (
    mode: WriteMode,
    act: (context: SummonContext) => Promise<unknown>,
  ): Promise<Observed & { record: MemorySummonRecord }> => {
    const { fake, host, log } = guarded(mode);
    const pr = fake.addPr();
    fake.clearCalls();
    const record = new MemorySummonRecord();
    const context = createSummonContext(host, {
      pr: pr.ref,
      head: pr.headSha,
      attempt: 1,
      now: new Date("2026-03-01T00:00:00Z"),
      markerNamespace: "hail",
      listOwnComments: () => Promise.resolve([]),
      summonRecord: record,
      outbound: (body) => body,
    });
    const got = await attempt(() => act(context));
    return {
      sent: fake.writes().length,
      logged: log.names(),
      op: log.events[0]?.fields["op"],
      record,
      ...got,
    };
  };

  const forgeWrite = async (op: WriteOp, mode: WriteMode): Promise<Observed> => {
    const { fake, host, log, world } = setup(mode);
    const got = await attempt(() => CALLS[op](host, world));
    return {
      sent: fake.writes().length,
      logged: log.names(),
      op: log.events[0]?.fields["op"],
      ...got,
    };
  };

  /** One attempt per outbound path. The record type makes a path without an attempt a compile error. */
  const PATHS: Record<OutboundPath, (mode: WriteMode) => Promise<Observed>> = {
    ...(Object.fromEntries(
      OPS.map((op) => [op, (mode: WriteMode) => forgeWrite(op, mode)]),
    ) as Record<WriteOp, (mode: WriteMode) => Promise<Observed>>),
    "git.push": (mode) => {
      const { host, log } = guarded(mode);
      return pushThrough(host, log);
    },
    "summon.postComment": (mode) => summonThrough(mode, (context) => context.postComment("Hi")),
    "summon.requestReview": (mode) =>
      summonThrough(mode, (context) => context.requestReview(["bob"])),
  };
  /** The guard's name for each path that is not a forge method. */
  const LOGGED_AS: Record<(typeof BEYOND_THE_HOST)[number], string> = {
    "git.push": "git.push",
    "summon.postComment": "comments.post",
    "summon.requestReview": "reviews.requestReview",
  };
  const loggedAs = (path: OutboundPath): string =>
    (LOGGED_AS as Record<string, string | undefined>)[path] ?? path;

  it("lists every write of the forge contract, the push credential among them", () => {
    const writes = Object.entries(FORGE_METHOD_ACCESS).flatMap(([service, methods]) =>
      Object.entries(methods)
        .filter(([, access]) => access === "write")
        .map(([method]) => `${service}.${method}`),
    );
    assert.deepEqual(Object.keys(PATHS).sort(), [...writes, ...BEYOND_THE_HOST].sort());
    assert.ok(writes.includes("identity.pushCredentials"));
    assert.equal(FORGE_METHOD_ACCESS.identity.gitCredentials, "read");
  });

  for (const path of [...OPS, ...BEYOND_THE_HOST]) {
    it(`shadow: ${path} sends nothing and is logged as effect.would`, async () => {
      const seen = await PATHS[path]("shadow");
      assert.equal(seen.error, undefined);
      assert.equal(seen.sent, 0);
      assert.deepEqual(seen.logged, ["effect.would"]);
      assert.equal(seen.op, loggedAs(path));
    });

    it(`off: ${path} sends nothing and is refused`, async () => {
      const seen = await PATHS[path]("off");
      assert.ok(seen.error instanceof WriteRefusedError);
      assert.equal(seen.error.op, loggedAs(path));
      assert.equal(seen.sent, 0);
      assert.deepEqual(seen.logged, ["effect.refused"]);
    });
  }

  it("git push: shadow reports a shadowed outcome and live pushes", async () => {
    const shadow = guarded("shadow");
    const held = await pushThrough(shadow.host, shadow.log);
    assert.equal((held.result as PushOutcome).kind, "shadowed");
    assert.equal(shadow.log.events[0]?.fields["repo"], "octo-org/widgets");
    const live = guarded("live");
    const sent = await pushThrough(live.host, live.log);
    assert.equal((sent.result as PushOutcome).kind, "pushed");
    assert.deepEqual(sent.logged, []);
  });

  it("git push: a host that was never guarded is refused, whatever it would have decided", async () => {
    const seen = await pushThrough(new FakeCodeHost(), new MemoryLogger());
    assert.ok(seen.error instanceof WriteRefusedError);
    assert.equal(seen.sent, 0);
  });

  it("push credential: live hands out the real one, shadow a stand-in, off nothing", async () => {
    const repo = { forgeId: "main", slug: "octo-org/widgets" };
    const live = guarded("live");
    const real = await live.host.identity.pushCredentials(repo);
    assert.equal(real.use, "push");
    assert.equal(isShadowId(real.password), false);
    assert.equal(live.fake.callsTo("identity.pushCredentials").length, 1);

    const shadow = guarded("shadow");
    const standIn = await shadow.host.identity.pushCredentials(repo);
    assert.ok(isShadowed(standIn));
    assert.ok(isShadowId(standIn.password));
    assert.deepEqual(shadow.fake.callsTo("identity.pushCredentials"), []);
    // The fetch credential is a read and stays available: a shadow run still clones.
    assert.equal(typeof (await shadow.host.identity.gitCredentials(repo)).password, "string");

    const off = guarded("off");
    await assert.rejects(off.host.identity.pushCredentials(repo), WriteRefusedError);
    assert.deepEqual(off.fake.callsTo("identity.pushCredentials"), []);
  });

  it("git push: refuses a fetch credential and the shadow stand-in even when live", async () => {
    const repo = { forgeId: "main", slug: "octo-org/widgets" };
    const live = guarded("live");
    const fetchOnly = await live.host.identity.gitCredentials(repo);
    const withFetch = await pushThrough(live.host, live.log, fetchOnly);
    assert.ok(withFetch.error instanceof WriteRefusedError);
    assert.match(withFetch.error.message, /not issued for pushing/u);
    assert.equal(withFetch.sent, 0);

    const standIn = await guarded("shadow").host.identity.pushCredentials(repo);
    const withStandIn = await pushThrough(live.host, live.log, standIn);
    assert.ok(withStandIn.error instanceof WriteRefusedError);
    assert.match(withStandIn.error.message, /withheld/u);
    assert.equal(withStandIn.sent, 0);
  });

  it("sendWhenLive: decides at the moment of sending", async () => {
    let mode: WriteMode = "shadow";
    const fake = new FakeCodeHost();
    const repo = fake.addRepo("octo-org/widgets");
    const log = new MemoryLogger();
    const host = guardWrites(fake, () => mode, { log });
    const write = { op: "git.push", target: "octo-org/widgets@topic", detail: { head: HEAD } };
    let sends = 0;
    const send = (): Promise<number> => Promise.resolve((sends += 1));
    assert.deepEqual(await sendWhenLive(host, repo, write, send), { sent: false, shadowed: true });
    mode = "live";
    assert.deepEqual(await sendWhenLive(host, repo, write, send), { sent: true, value: 1 });
    mode = "off";
    await assert.rejects(sendWhenLive(host, repo, write, send), WriteRefusedError);
    await assert.rejects(sendWhenLive(fake, repo, write, send), /not write-guarded/u);
    assert.equal(sends, 1);
    assert.deepEqual(log.names(), ["effect.would", "effect.refused"]);
  });

  it("summon context: cannot be built over an unguarded host, and a hand-made one is refused", () => {
    const fake = new FakeCodeHost();
    fake.addRepo("octo-org/widgets");
    const pr = fake.addPr();
    const input = {
      pr: pr.ref,
      head: pr.headSha,
      attempt: 1,
      now: new Date("2026-03-01T00:00:00Z"),
      markerNamespace: "hail",
      listOwnComments: () => Promise.resolve([]),
      summonRecord: new MemorySummonRecord(),
      outbound: (body: string) => body,
    };
    assert.throws(() => createSummonContext(fake, input), WriteRefusedError);
    const real = createSummonContext(
      guardWrites(fake, () => "live", { log: new MemoryLogger() }),
      input,
    );
    assertSummonContext(real);
    // A copy keeps the functions but not the proof of where they came from.
    assert.throws(() => {
      assertSummonContext({ ...real });
    }, WriteRefusedError);
  });

  it("summon context: live posts through the outbound guard; shadow stores nothing in the summon record", async () => {
    const live = guarded("live");
    const pr = live.fake.addPr();
    const context = createSummonContext(live.host, {
      pr: pr.ref,
      head: pr.headSha,
      attempt: 1,
      now: new Date("2026-03-01T00:00:00Z"),
      markerNamespace: "hail",
      listOwnComments: () => Promise.resolve([]),
      summonRecord: new MemorySummonRecord(),
      outbound: (body) => body.replace("secret", "[removed]"),
    });
    const posted = await context.postComment("a secret");
    assert.equal(isShadowId(posted.id), false);
    assert.equal(live.fake.callsTo("comments.post")[0]?.args[1], "a [removed]");

    const held = await summonThrough("shadow", async (shadowed) => {
      await shadowed.summonRecord.begin(new Date("2026-03-01T00:00:00Z"));
      const comment = await shadowed.postComment("Hi");
      assert.ok(isShadowId(comment.id));
      await shadowed.summonRecord.confirm(comment.id);
    });
    assert.equal(held.error, undefined);
    assert.equal(held.record.state, null);
    assert.deepEqual(held.record.calls, []);
  });

  it("source: only the guarded push runs `git push`, and every reviewer checks its summon context", () => {
    const files = sourceFiles(SRC).map((file) => ({
      name: relative(SRC, file).split("\\").join("/"),
      text: readFileSync(file, "utf8"),
    }));
    // A git argument list that begins with the push subcommand.
    const pushers = files.filter((file) => /\[\s*"push"\s*,/u.test(file.text));
    assert.deepEqual(
      pushers.map((file) => file.name),
      ["workspace/hostGit.ts"],
    );
    assert.match(pushers[0]?.text ?? "", /sendWhenLive\(/u);
    const summoners = files.filter(
      (file) => file.name.startsWith("reviewers/") && /\bsummon\(context\)\s*\{/u.test(file.text),
    );
    assert.ok(summoners.length >= 4);
    for (const file of summoners) {
      assert.match(
        file.text,
        /summon\(context\)\s*\{\s*assertSummonContext\(context\);/u,
        file.name,
      );
    }
    // The push credential is requested nowhere that could hand it on without the guarded host.
    const literal = files.filter(
      (file) => !file.name.startsWith("forge/") && /postComment\s*[(:]/u.test(file.text),
    );
    assert.deepEqual(literal.map((file) => file.name).sort(), [
      "reviewers/commentSummoned.ts",
      "reviewers/summonContext.ts",
      "reviewers/types.ts",
    ]);
  });
});
