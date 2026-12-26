import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LeaseLostError } from "../../../src/core/types.js";
import { createWritePacer } from "../../../src/forge/github/pacing.js";
import {
  DOWNLOAD_TIMEOUT_MS,
  FetchTransport,
  REQUEST_TIMEOUT_MS,
  isOutcomeUnknown,
} from "../../../src/forge/transport.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import type { CodeHost, PrRef, TokenProvider } from "../../../src/forge/types.js";
import {
  WriteRefusedError,
  guardWrites,
  isShadowed,
  leaveQueueAfterStop,
} from "../../../src/forge/writeGuard.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import type { Scope } from "../../../src/pipeline/handlers/common.js";
import { sendMerge } from "../../../src/pipeline/handlers/mergeIo.js";
import type { MergePlan } from "../../../src/pipeline/merge/types.js";
import { withFurtherSendCheck, withSendCheck } from "../../../src/util/sendCheck.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { StubFetch } from "../stubFetch.js";
import { setup, tokens } from "./hostSetup.js";
import { MERGE, pullJson } from "./restFixtures.js";
import { API } from "./stubTransport.js";

const pr: PrRef = { repo: { forgeId: "github", slug: "octo-org/widgets" }, number: 7 };
const HEAD = "a".repeat(40);
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setImmediate(done));
};

/** The real adapter, pacer, transport and guard over a scripted `fetch`. */
function lane(credentials: TokenProvider = tokens) {
  const stub = new StubFetch();
  const clock = new FakeClock();
  const transport = new FetchTransport({
    ...{ baseUrl: API, fetch: stub.fetch, tokens: credentials, clock },
    effectOf: ({ body }) => (JSON.stringify(body ?? "").includes("query(") ? "read" : "write"),
  });
  const pacer = createWritePacer({ clock });
  const { host } = setup("app", { transport, pacer });
  const at: { mode: WriteMode } = { mode: "live" };
  const guarded = guardWrites(host, () => at.mode, { log: new MemoryLogger(), clock });
  const post = (on: CodeHost, text: string) => on.comments.post({ kind: "pr", ...pr }, text);
  const comment = {
    ...{ id: 1, node_id: "n", body: "x", html_url: "https://forge.example/c/1" },
    ...{ created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
    user: { login: "hail-bot[bot]", id: 5, type: "Bot" },
  };
  return { stub, clock, pacer, at, guarded, post, comment };
}

describe("a write that waits for its turn", () => {
  it("is not sent when its job may not send any more after the spacing", async () => {
    const { stub, clock, guarded, post, comment } = lane();
    stub.reply({ status: 201, body: comment }, { status: 201, body: comment });
    await post(guarded, "first");
    let held = true;
    const second = withSendCheck(
      () => (held ? Promise.resolve() : Promise.reject(new LeaseLostError())),
      () => post(guarded, "second"),
    );
    const refused = assert.rejects(second, LeaseLostError);
    await settle();
    held = false;
    clock.advance(1_000);
    await refused;
    assert.equal(stub.sent.length, 1);
  });

  it("is asked about the job that made it, not about the one before it", async () => {
    const { stub, clock, guarded, post, comment } = lane();
    stub.reply({ status: 201, body: comment }, { status: 201, body: comment });
    const asked: string[] = [];
    const job = (name: string) =>
      withSendCheck(
        () => {
          asked.push(name);
          return Promise.resolve();
        },
        () => post(guarded, name),
      );
    const both = Promise.all([job("one"), job("two")]);
    await settle();
    // Both were asked before they took a place, then each when its turn came.
    assert.deepEqual(asked, ["one", "two", "one"]);
    clock.advance(1_000);
    await both;
    assert.deepEqual(asked, ["one", "two", "one", "two"]);
  });

  for (const [mode, sees] of [
    ["shadow", (result: unknown) => isShadowed(result)],
    ["off", (result: unknown) => result instanceof WriteRefusedError],
  ] as const) {
    it(`is held back when the mode turns ${mode} meanwhile`, async () => {
      const { stub, clock, at, guarded, post, comment } = lane();
      stub.reply({ status: 201, body: comment }, { status: 201, body: comment });
      await post(guarded, "first");
      const second = post(guarded, "second").catch((error: unknown) => error);
      await settle();
      at.mode = mode;
      clock.advance(1_000);
      assert.ok(sees(await second));
      assert.equal(stub.sent.length, 1);
    });
  }

  it("is asked again before it is repeated with a fresh credential", async () => {
    const { stub, guarded, post } = lane();
    let may = true;
    stub.reply(() => {
      may = false;
      return { status: 401, body: {} };
    });
    const check = () => (may ? Promise.resolve() : Promise.reject(new LeaseLostError()));
    await assert.rejects(
      withSendCheck(check, () => post(guarded, "text")),
      LeaseLostError,
    );
    assert.equal(stub.sent.length, 1);
  });

  it("may read in its check, also with a query, without asking itself again", async () => {
    const { stub, guarded, post, comment } = lane();
    let asked = 0;
    stub.reply(({ url, method }) => {
      assert.deepEqual([url, method], [`${API}/graphql`, "POST"]);
      return { body: { data: { repository: { mergeQueue: null } } } };
    });
    stub.reply(({ url }) => {
      assert.equal(url, `${API}/graphql`);
      return { body: { data: { repository: { mergeQueue: null } } } };
    });
    stub.reply({ status: 201, body: comment });
    const reads = async (): Promise<void> => {
      asked += 1;
      await guarded.mergeQueue?.enabledFor(pr.repo, "main");
    };
    await withFurtherSendCheck(reads, () => post(guarded, "text"));
    assert.deepEqual([asked, stub.sent.length], [2, 3]);
  });

  it("leaves the merge queue after a stop, also in shadow mode, but not for a lost lease", async () => {
    const entry = { id: "e", state: "QUEUED", enqueuedAt: "2026-01-01T00:00:00Z", enqueuer: null };
    const pull = { id: "p", headRefOid: HEAD, mergeQueueEntry: entry };
    for (const lost of [false, true]) {
      const { stub, at, guarded } = lane();
      at.mode = "shadow";
      stub.reply({ body: { data: { repository: { pullRequest: pull } } } });
      stub.reply({ body: { data: { dequeuePullRequest: { mergeQueueEntry: null } } } });
      const made = {
        ...{ threadKey: "octo-org/widgets#7", kind: "merge", key: HEAD, head: HEAD },
        state: "confirmed",
        detail: { mode: "queue", state: "requested" },
        ...{ updatedAt: new Date(0), readAt: new Date(0) },
      } as const;
      let asked = 0;
      const lease = (): Promise<void> =>
        lost && (asked += 1) > 1 ? Promise.reject(new LeaseLostError()) : Promise.resolve();
      const left = withSendCheck(lease, () => leaveQueueAfterStop(guarded, pr, made, "no-consent"));
      if (lost) await assert.rejects(left, LeaseLostError);
      else await left;
      assert.equal(stub.sent.length, lost ? 1 : 2);
    }
  });
});

describe("a request that is not answered", () => {
  it("ends after a time, and the next write goes out", async () => {
    const { stub, clock, guarded, post, comment } = lane();
    stub.reply(
      ({ signal }) => new Promise((_, reject) => signal?.addEventListener("abort", reject)),
    );
    stub.reply({ status: 201, body: comment });
    const first = post(guarded, "first").catch((error: unknown) => error);
    const second = post(guarded, "second");
    await settle();
    clock.advance(REQUEST_TIMEOUT_MS);
    assert.ok(isOutcomeUnknown(await first), "nobody knows whether it arrived");
    await settle();
    clock.advance(1_000);
    await second;
    assert.equal(stub.sent.length, 2, "the first is not sent again");
  });

  it("leaves a long download more time than an answer", async () => {
    const { stub, clock } = lane();
    const hangs = ({ signal }: { signal: AbortSignal | undefined }): Promise<never> =>
      new Promise((_, reject) => signal?.addEventListener("abort", reject));
    const transport = new FetchTransport({
      ...{ baseUrl: API, fetch: stub.fetch, tokens, clock, retry: { attempts: 1 } },
    });
    stub.reply(hangs);
    let ended = false;
    const log = transport.request({ method: "GET", path: "log", tailBytes: 100 }).finally(() => {
      ended = true;
    });
    const failed = assert.rejects(log, (error) => isHostError(error, "transient"));
    await settle();
    clock.advance(REQUEST_TIMEOUT_MS);
    await settle();
    assert.equal(ended, false);
    clock.advance(DOWNLOAD_TIMEOUT_MS);
    await failed;
  });

  it("settles a merge by reading, and never sends it twice", async () => {
    for (const merged of [true, false]) {
      const { stub, clock, guarded } = lane();
      const hung: string[] = [];
      stub.reply(({ method, signal }) => {
        hung.push(method);
        return new Promise((_, reject) => signal?.addEventListener("abort", reject));
      });
      stub.reply(({ method }) => {
        hung.push(method);
        return {
          status: merged ? 200 : 404,
          body: merged ? pullJson({ state: "closed", merged_at: "2026-01-02T00:00:00Z" }) : {},
        };
      });
      const sent = guarded.prs
        .merge(pr, { method: "squash", expectedHead: HEAD })
        .catch((error: unknown) => error);
      await settle();
      clock.advance(REQUEST_TIMEOUT_MS);
      const result = await sent;
      assert.deepEqual(hung, ["PUT", "GET"]);
      if (merged) assert.deepEqual(result, {}, "merged; the read does not say by which commit");
      else assert.ok(isHostError(result));
    }
  });

  it("does not count a merge as asked for when an error came before its request", async () => {
    const plan: MergePlan = {
      ...{ kind: "plan", mode: "direct", strategy: "squash", expectedHead: HEAD },
      ...{ baseBranch: "main", effectKey: HEAD, commitTitle: null, commitBody: null },
      ...{ deleteBranch: { wouldDelete: false, reason: "not-configured" }, headGuard: "native" },
    };
    const merge = async ({ guarded, clock }: ReturnType<typeof lane>, mode: "direct" | "queue") => {
      const known = { permissions: undefined, roles: new Map(), settings: {}, epoch: 1 };
      const scope = { host: guarded, repo: pr.repo, pr, ...known } as unknown as Scope;
      const sent = sendMerge(
        { clock },
        scope,
        { ...plan, mode },
        "live",
        () => Promise.resolve(null),
        () => Promise.resolve(true),
      );
      // A read after the error is tried again after a pause, which this clock has to pass.
      for (let pause = 0; pause < 5; pause += 1) {
        await settle();
        clock.advance(1_000);
      }
      return sent;
    };
    const pull = { id: "p", headRefOid: HEAD, mergeQueueEntry: null };

    const queue = lane();
    queue.stub.reply({ status: 502 });
    assert.equal((await merge(queue, "queue")).kind, "unread", "the entry could not be read");
    queue.stub.reply({ body: { data: { repository: { pullRequest: pull } } } });
    queue.stub.reply({ body: { data: { enqueuePullRequest: { mergeQueueEntry: null } } } });
    assert.equal((await merge(queue, "queue")).kind, "ok");
    const enqueued = queue.stub.sent.filter(({ body }) => body?.includes("enqueuePullRequest("));
    assert.equal(enqueued.length, 1);

    let broken = true;
    const flaky: TokenProvider = {
      ...tokens,
      token: (...args) =>
        broken ? Promise.reject(new HostError("transient", "no token")) : tokens.token(...args),
    };
    const direct = lane(flaky);
    assert.equal((await merge(direct, "direct")).kind, "unread", "there was no credential");
    broken = false;
    direct.stub.reply({ body: { merged: true, sha: MERGE } });
    assert.equal((await merge(direct, "direct")).kind, "ok");
    assert.deepEqual(
      direct.stub.sent.map(({ method }) => method),
      ["PUT"],
    );
  });
});
