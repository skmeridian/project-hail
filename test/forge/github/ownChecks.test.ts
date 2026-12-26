import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GitHubAppTokens } from "../../../src/forge/github/auth.js";
import { createGitHubCodeHost } from "../../../src/forge/github/host.js";
import { UNPACED } from "../../../src/forge/github/pacing.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import type { HttpRequest, HttpTransport } from "../../../src/forge/types.js";
import { SteppingClock } from "../stubFetch.js";
import { setup, tokens } from "./hostSetup.js";
import { HEAD, R, repo } from "./restFixtures.js";
import { API, StubTransport } from "./stubTransport.js";

function withApp() {
  const [shared, own] = [new StubTransport(), new StubTransport()];
  const host = createGitHubCodeHost({
    ...{ forgeId: "github", defaultForgeId: "github", tokens, apiUrl: API, pacer: UNPACED },
    ...{ transport: shared, webhookSecrets: ["invented-webhook-secret"] },
    ownChecks: { transport: own, appId: () => Promise.resolve(4242) },
  });
  return { shared, own, host };
}
const check = { name: "hail/review", sha: HEAD, summary: "All good." } as const;

describe("Hail's own check on GitHub", () => {
  it("is a check run at the full commit, sent with the credential made for it", async () => {
    const { shared, own, host } = withApp();
    own.on("POST", `${R}/check-runs`, { status: 201, json: { id: 1 } });
    const bodies = [];
    for (const state of ["pending", "success", "failure"] as const) {
      await host.checks.publishOwn?.(repo, { ...check, state });
      bodies.push(own.requests.at(-1)?.body);
    }
    const base = { name: "hail/review", head_sha: HEAD };
    const output = { title: "All good.", summary: "All good." };
    assert.deepEqual(bodies, [
      { ...base, status: "in_progress", output },
      { ...base, status: "completed", conclusion: "success", output },
      { ...base, status: "completed", conclusion: "failure", output },
    ]);
    assert.equal(shared.requests.length, 0);
    assert.equal(await host.checks.ownSource?.(), "app:4242", "the form a run's source has");
  });

  it("takes a commit id of a repository that uses SHA-256", async () => {
    const { own, host } = withApp();
    own.on("POST", `${R}/check-runs`, { status: 201, json: { id: 1 } });
    const sha = "a1".repeat(32);
    await host.checks.publishOwn?.(repo, { ...check, sha, state: "success" });
    assert.equal((own.requests.at(-1)?.body as { head_sha: string }).head_sha, sha);
  });

  it("refuses a shortened commit before any request", async () => {
    const { own, host } = withApp();
    const cut = host.checks.publishOwn?.(repo, { ...check, sha: "abc1234", state: "success" });
    await assert.rejects(cut ?? Promise.resolve(), (error) => isHostError(error, "validation"));
    assert.equal(own.requests.length, 0);
  });

  it("is not offered without an App, because nobody else can create a check run", () => {
    const { checks } = setup("user").host;
    assert.deepEqual([checks.ownSource, checks.publishOwn], [undefined, undefined]);
  });
});

describe("the App's token for its own check", () => {
  const app = (answer: (request: HttpRequest) => unknown) => {
    const requests: HttpRequest[] = [];
    const transport: HttpTransport = {
      request: (request) => {
        requests.push(request);
        return Promise.resolve().then(() => ({
          ...{ status: 200, headers: {}, text: "", notModified: false, json: answer(request) },
        }));
      },
    };
    const clock = new SteppingClock(new Date("2026-01-01T00:00:00Z"));
    return { requests, tokens: new GitHubAppTokens({ app: transport, clock }) };
  };

  it("asks for that permission alone, and a refusal names what the App lacks", async () => {
    const { requests, tokens: own } = app(({ method }) => {
      if (method === "GET") return { id: 77 };
      throw new HostError("validation", "permissions not granted", 422);
    });
    await assert.rejects(own.forUse("checks").token({ repo }), (error) => {
      assert.ok(isHostError(error, "forbidden"));
      assert.match(error.message, /Checks: write/u);
      return true;
    });
    const { permissions } = requests.at(-1)?.body as { permissions: object };
    assert.deepEqual(permissions, { metadata: "read", checks: "write" });
    await assert.rejects(own.forUse("write").token({ repo }), (e) => isHostError(e, "validation"));
  });

  it("reads the App's id once, and again after a failed read", async () => {
    let fails = true;
    const { requests, tokens: own } = app(() => {
      if (fails) throw new HostError("transient", "later", 503);
      return { id: 4242 };
    });
    await assert.rejects(own.appId(), (error) => isHostError(error, "transient"));
    fails = false;
    assert.deepEqual([await own.appId(), await own.appId()], [4242, 4242]);
    assert.deepEqual(
      requests.map(({ path }) => path),
      ["/app", "/app"],
    );
  });
});
