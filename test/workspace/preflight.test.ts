import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import type { RootIsolationQuery, RootProbe } from "../../src/workspace/preflight.js";
import { checkRootIsolation } from "../../src/workspace/preflight.js";
import { makeTempRoot } from "./support/harness.js";

const WORK = path.resolve("srv", "hail", "work");
const HOST = path.resolve("srv", "hail", "host");

/** A probe that answers from fixed facts and counts what it was asked. */
function fakeProbe(
  facts: { uid: number; gid: number; mode: number } | null,
  canWrite = true,
  platform: NodeJS.Platform = "linux",
): RootProbe & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    platform,
    stat(dir) {
      asked.push(`stat:${dir}`);
      return Promise.resolve(facts);
    },
    canWrite(dir) {
      asked.push(`access:${dir}`);
      return Promise.resolve(canWrite);
    },
  };
}

const query = (over: Partial<RootIsolationQuery> = {}): RootIsolationQuery => ({
  workRoot: WORK,
  hostRoot: HOST,
  runnerEnforcement: "tool-policy",
  agentIdentity: { kind: "same-user" },
  ...over,
});
const codes = async (q: RootIsolationQuery, probe: RootProbe): Promise<string[]> =>
  (await checkRootIsolation(q, probe)).map((problem) => problem.code);
const OWNED = { uid: 1000, gid: 1000, mode: 0o40750 };

describe("checkRootIsolation", () => {
  it("reports that a same-user agent below sandboxed can write the host root", async () => {
    for (const runnerEnforcement of ["tool-policy", "prompt-only"] as const) {
      assert.deepEqual(await codes(query({ runnerEnforcement }), fakeProbe(OWNED)), [
        "host-root-writable-by-agent",
      ]);
    }
    // The host itself cannot write it either: nothing to report.
    assert.deepEqual(await codes(query(), fakeProbe(OWNED, false)), []);
  });

  it("relies on the sandbox when the runner is sandboxed", async () => {
    assert.deepEqual(await codes(query({ runnerEnforcement: "sandboxed" }), fakeProbe(OWNED)), []);
  });

  it("judges another account from the directory's owner, group and mode", async () => {
    const other = (uid: number, gids: number[] = []): RootIsolationQuery =>
      query({ agentIdentity: { kind: "other-user", uid, gids } });
    assert.deepEqual(await codes(other(2000, [2000]), fakeProbe(OWNED)), []);
    // In the directory's group, which has no write bit.
    assert.deepEqual(await codes(other(2000, [1000]), fakeProbe(OWNED)), []);
    const writable = ["host-root-writable-by-agent"];
    assert.deepEqual(
      await codes(other(2000, [1000]), fakeProbe({ ...OWNED, mode: 0o40770 })),
      writable,
    );
    assert.deepEqual(await codes(other(2000), fakeProbe({ ...OWNED, mode: 0o40757 })), writable);
    assert.deepEqual(await codes(other(1000), fakeProbe(OWNED)), writable);
    assert.deepEqual(await codes(other(0), fakeProbe(OWNED)), writable);
  });

  it("says so when it cannot tell", async () => {
    const unknown = query({ agentIdentity: { kind: "other-user" } });
    assert.deepEqual(await codes(unknown, fakeProbe(OWNED)), ["cannot-verify"]);
    const onWindows = query({ agentIdentity: { kind: "other-user", uid: 2000 } });
    assert.deepEqual(await codes(onWindows, fakeProbe(OWNED, true, "win32")), ["cannot-verify"]);
  });

  it("reports overlapping roots and a missing host root", async () => {
    const sandboxed = { runnerEnforcement: "sandboxed" } as const;
    assert.deepEqual(await codes(query({ ...sandboxed, hostRoot: WORK }), fakeProbe(OWNED)), [
      "roots-overlap",
    ]);
    assert.deepEqual(
      await codes(query({ ...sandboxed, hostRoot: path.join(WORK, "host") }), fakeProbe(OWNED)),
      ["roots-overlap"],
    );
    assert.deepEqual(
      await codes(query({ ...sandboxed, workRoot: path.join(HOST, "work") }), fakeProbe(OWNED)),
      ["roots-overlap"],
    );
    assert.deepEqual(await codes(query(), fakeProbe(null)), ["host-root-missing"]);
  });

  it("only stats and checks access on the host root", async () => {
    const probe = fakeProbe(OWNED);
    await checkRootIsolation(query(), probe);
    assert.deepEqual(probe.asked, [`stat:${HOST}`, `access:${HOST}`]);
  });

  it("finds the problem on a real directory the host owns, and creates nothing", async () => {
    const root = await makeTempRoot();
    try {
      const workRoot = path.join(root.dir, "work");
      const hostRoot = path.join(root.dir, "host");
      await mkdir(workRoot);
      const real = { workRoot, hostRoot, agentIdentity: { kind: "same-user" } } as const;
      const missing = await checkRootIsolation({ ...real, runnerEnforcement: "prompt-only" });
      assert.deepEqual(
        missing.map((problem) => problem.code),
        ["host-root-missing"],
      );
      await mkdir(hostRoot);
      const found = await checkRootIsolation({ ...real, runnerEnforcement: "prompt-only" });
      assert.deepEqual(
        found.map((problem) => problem.code),
        ["host-root-writable-by-agent"],
      );
      assert.deepEqual(await checkRootIsolation({ ...real, runnerEnforcement: "sandboxed" }), []);
    } finally {
      await root.dispose();
    }
  });
});
