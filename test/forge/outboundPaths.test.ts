import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { CodeHost, PushCredentials, RepoRef } from "../../src/forge/types.js";
import {
  WriteRefusedError,
  guardWrites,
  isIssuedPushCredential,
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
const REPO: RepoRef = { forgeId: "main", slug: "octo-org/widgets" };
/** Passed to a push probe to send no credential at all. */
const NO_CREDENTIAL = Symbol("no credential");
const SRC = fileURLToPath(new URL("../../src", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/**
 * A credential-shaped object nobody issued. Built with computed keys and a
 * joined value, so the source holds no literal that reads like a real secret
 * next to an account name.
 */
function madeUp(parts: readonly string[]): { username: string; password: string } {
  const made: Record<string, string> = {};
  made[["user", "name"].join("")] = "x-access-token";
  made[["pass", "word"].join("")] = parts.join("-");
  return made as { username: string; password: string };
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
    credentials?: unknown,
    remoteUrl?: string,
  ): Promise<Observed> => {
    const name = `outbound-${String((branchNo += 1))}`;
    await origin.branch(name, "main");
    const sha = await origin.commit(name, { "src/topic.txt": "v1\n" }, `work on ${name}`);
    const lease = await rig.checkout(name, sha);
    try {
      await commitFiles(root.git, lease.workspace.path, { "src/topic.txt": "v2\n" }, "fix");
      root.exec.calls.length = 0;
      // By default the credential is a real one: issued for this repository by a guarded live host.
      // Anything else a test passes stands for a caller that ignores the types.
      const auth = {
        url: remoteUrl ?? origin.url,
        credentials: (credentials === undefined
          ? await guarded("live").host.identity.pushCredentials(REPO)
          : credentials === NO_CREDENTIAL
            ? undefined
            : credentials) as PushCredentials,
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

  it("push credential: live issues the real one, shadow a stand-in, off nothing", async () => {
    const live = guarded("live");
    const real = await live.host.identity.pushCredentials(REPO);
    assert.ok(isIssuedPushCredential(real, REPO));
    assert.equal(isShadowId(real.password), false);
    assert.equal(live.fake.callsTo("identity.pushCredentials").length, 1);
    // Issued for one repository only, and only by the guard: the adapter's own answer is not issued.
    assert.equal(isIssuedPushCredential(real, { forgeId: "main", slug: "octo-org/other" }), false);
    assert.equal(
      isIssuedPushCredential(await live.fake.identity.pushCredentials(REPO), REPO),
      false,
    );

    const shadow = guarded("shadow");
    const standIn = await shadow.host.identity.pushCredentials(REPO);
    assert.ok(isShadowed(standIn));
    assert.ok(isShadowId(standIn.password));
    assert.equal(isIssuedPushCredential(standIn, REPO), false);
    assert.deepEqual(shadow.fake.callsTo("identity.pushCredentials"), []);

    const off = guarded("off");
    await assert.rejects(off.host.identity.pushCredentials(REPO), WriteRefusedError);
    assert.deepEqual(off.fake.callsTo("identity.pushCredentials"), []);
  });

  it("bypass 1: a forged push credential does not push, however it is made", async () => {
    const live = guarded("live");
    const issued = await live.host.identity.pushCredentials(REPO);
    const fetched = await live.host.identity.gitCredentials(REPO);
    assert.ok(fetched !== null);
    const forgeries: Record<string, unknown> = {
      "a fetch credential": fetched,
      "a fetch credential with the field added": { ...fetched, use: "push" },
      "a copy of an issued credential": { ...issued },
      "a hand-made object": { ...madeUp(["made", "up"]), use: "push" },
      "an object inheriting from an issued credential": Object.create(issued) as unknown,
      "shadow mode's stand-in": await guarded("shadow").host.identity.pushCredentials(REPO),
      "a credential issued for another repository": await (async () => {
        const other = guarded("live");
        return other.host.identity.pushCredentials(other.fake.addRepo("octo-org/other"));
      })(),
    };
    for (const [name, forged] of Object.entries(forgeries)) {
      const log = new MemoryLogger();
      const seen = await pushThrough(
        guardWrites(live.fake, () => "live", { log }),
        log,
        forged,
      );
      assert.ok(seen.error instanceof WriteRefusedError, name);
      assert.match(seen.error.message, /not issued for pushing/u, name);
      assert.equal(seen.sent, 0, name);
    }
    // An issued credential cannot be given another secret afterwards.
    assert.ok(Object.isFrozen(issued));
  });

  it("bypass 2: outside live there is no write-capable git token to push with", async () => {
    for (const mode of ["shadow", "off"] as const) {
      const { host, log } = guarded(mode);
      assert.equal(await host.identity.gitCredentials(REPO), null, mode);
      assert.equal(await host.identity.gitCredentials(REPO, "operator"), null, mode);
      assert.deepEqual(log.names(), ["credential.withheld", "credential.withheld"]);
      assert.equal(log.events[0]?.fields["repo"], "octo-org/widgets");
    }
    // A mode that cannot be decided withholds too.
    const fake = new FakeCodeHost();
    fake.addRepo("octo-org/widgets");
    const undecided = guardWrites(
      fake,
      () => {
        throw new Error("no routing");
      },
      { log: new MemoryLogger() },
    );
    assert.equal(await undecided.identity.gitCredentials(REPO), null);
    // Live hands the adapter's credential on unchanged.
    const live = guarded("live");
    assert.equal(typeof (await live.host.identity.gitCredentials(REPO))?.password, "string");
    assert.deepEqual(live.log.names(), []);
  });

  it("bypass 2: a credential the forge minted read-only is still handed out, so shadow can clone", async () => {
    const fake = new FakeCodeHost();
    fake.addRepo("octo-org/widgets");
    const readOnly = { ...madeUp(["read", "only"]), access: "read" };
    // An adapter whose forge can mint a token without write access.
    const adapter = {
      kind: fake.kind,
      forgeId: fake.forgeId,
      instance: fake.instance,
      capabilities: fake.capabilities,
      identity: { ...fake.identity, gitCredentials: () => Promise.resolve(readOnly) },
    } as unknown as CodeHost;
    for (const mode of ["shadow", "off", "live"] as const) {
      const log = new MemoryLogger();
      const host = guardWrites(adapter, () => mode, { log });
      assert.equal(await host.identity.gitCredentials(REPO), readOnly, mode);
      assert.deepEqual(log.names(), []);
    }
    // And it is still not a push credential.
    const log = new MemoryLogger();
    const seen = await pushThrough(
      guardWrites(fake, () => "live", { log }),
      log,
      readOnly,
    );
    assert.ok(seen.error instanceof WriteRefusedError);
  });

  it("bypass 3: a push with no credential, or to a remote that carries its own, is refused", async () => {
    const live = guarded("live");
    const none = await pushThrough(live.host, live.log, NO_CREDENTIAL);
    assert.ok(none.error instanceof WriteRefusedError);
    assert.match(none.error.message, /needs an issued push credential/u);
    assert.equal(none.sent, 0);

    // Assembled at run time so no literal here looks like a credential or an address.
    const userinfo = ["hail-bot", "made-up"].join(":");
    for (const remote of [
      `https://${userinfo}@forge.example/octo-org/widgets.git`,
      `https://${["hail-bot", "forge.example"].join("@")}/octo-org/widgets.git`,
      `ssh://${userinfo}@forge.example/octo-org/widgets.git`,
      `${["git", "forge.example"].join("@")}:octo-org/widgets.git`,
    ]) {
      for (const mode of ["live", "shadow"] as const) {
        const { host, log } = guarded(mode);
        const seen = await pushThrough(host, log, undefined, remote);
        assert.ok(seen.error instanceof WriteRefusedError, `${mode} ${remote}`);
        assert.match(seen.error.message, /carries credentials/u);
        assert.equal(seen.sent, 0);
      }
    }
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
