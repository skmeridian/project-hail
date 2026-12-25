import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { composeForges } from "../../../src/cli/compose/forges.js";
import { composeSecrets } from "../../../src/cli/compose/secrets.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { FetchFn } from "../../../src/forge/transport.js";
import { minimal } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeConfigFiles } from "../../fakes/configFiles.js";
import { MemoryLogger } from "../../fakes/logger.js";

const forge = (token: string) => ({
  kind: "github",
  auth: { type: "token", token: `\${secret:${token}}`, read_token: `\${secret:${token}_read}` },
  bot_id: "4000",
  webhook: { secret: "${secret:hook}" },
});

/** Two forges on the same host, each with its own credentials. */
const CONFIG = parseConfig(
  minimal({
    secrets: {
      one: "env:ONE",
      one_read: "env:ONE_READ",
      two: "env:TWO",
      two_read: "env:TWO_READ",
      hook: "env:HOOK",
    },
    forges: { main: forge("one"), second: forge("two") },
    default_forge: "main",
    repos: {
      "octo-org/widgets": { mode: "shadow" },
      "octo-org/gadgets": { mode: "shadow", forge: "second" },
    },
  }),
);
const env = {
  ONE: "invented-one",
  ONE_READ: "invented-one-read",
  TWO: "invented-two",
  TWO_READ: "invented-two-read",
  HOOK: "invented-webhook-secret-value",
};

describe("composed forges: conditional reads", () => {
  it("asks again with the validator, and never shares an answer between credentials", async () => {
    const seen: { credential: string | undefined; validator: string | undefined }[] = [];
    const fetch: FetchFn = (_url, init) => {
      const validator = init.headers["if-none-match"];
      seen.push({ credential: init.headers["authorization"], validator });
      const headers = new Map([
        ["content-type", "application/json"],
        ["etag", '"v1"'],
      ]);
      return Promise.resolve({
        status: validator === undefined ? 200 : 304,
        headers: {
          forEach: (callback) => headers.forEach((value, name) => void callback(value, name)),
        },
        text: () =>
          Promise.resolve(validator === undefined ? '{"id":5001,"default_branch":"main"}' : ""),
      });
    };
    const clock = new FakeClock();
    const secrets = composeSecrets(CONFIG, {
      env,
      files: new FakeConfigFiles({}),
      now: () => clock.now(),
    });
    const forges = await composeForges(CONFIG, {
      secrets,
      fetch,
      clock,
      log: new MemoryLogger(),
    });
    const repo = { forgeId: "main", slug: "octo-org/widgets" };
    assert.equal(await forges.get("main").repo.defaultBranch(repo), "main");
    assert.equal(await forges.get("main").repo.defaultBranch(repo), "main");
    // The same repository read through the other forge: another credential, so nothing is known yet.
    await forges.get("second").repo.defaultBranch({ ...repo, forgeId: "second" });
    assert.deepEqual(
      seen.map(({ validator }) => validator),
      [undefined, '"v1"', undefined],
    );
    assert.equal(new Set(seen.map(({ credential }) => credential)).size, 2);
  });
});

describe("composed forges: re-running CI", () => {
  const composed = async (allow: boolean) => {
    const config = parseConfig(
      minimal({
        secrets: { one: "env:ONE", one_read: "env:ONE_READ", hook: "env:HOOK" },
        forges: { main: { ...forge("one"), allow_ci_reruns: allow } },
        repos: { "octo-org/widgets": { mode: "live" } },
      }),
    );
    const clock = new FakeClock();
    const seen: string[] = [];
    const forges = await composeForges(config, {
      secrets: composeSecrets(config, {
        ...{ env, files: new FakeConfigFiles({}), now: () => clock.now() },
      }),
      fetch: (url, init) => {
        seen.push(`${init.method} ${new URL(url).pathname}`);
        return Promise.resolve({
          status: init.method === "POST" ? 201 : 200,
          headers: { forEach: (callback) => void callback("application/json", "content-type") },
          text: () => Promise.resolve('{"total_count":1,"workflow_runs":[{"id":900}]}'),
        });
      },
      ...{ clock, log: new MemoryLogger() },
    });
    return { reruns: forges.get("main").ciReruns, seen };
  };

  it("is there only where the operator allowed it", async () => {
    assert.equal((await composed(false)).reruns, undefined);
    const { reruns, seen } = await composed(true);
    const repo = { forgeId: "main", slug: "octo-org/widgets" };
    await reruns?.rerun(repo, "500", { failedOnly: true });
    assert.deepEqual(seen, [
      "GET /repos/octo-org/widgets/actions/runs",
      "POST /repos/octo-org/widgets/actions/runs/900/rerun-failed-jobs",
    ]);
  });
});
