import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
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

describe("composed forges: signing in as an app", () => {
  it("exchanges a signed token for an installation token, and reads with that one", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const config = parseConfig(
      minimal({
        forges: {
          main: {
            kind: "github",
            auth: { type: "app", app_id: 4242, private_key: "${env:APP_KEY}" },
            bot_id: "4000",
            webhook: { secret: "${env:HOOK}" },
          },
        },
        repos: { "octo-org/widgets": { mode: "shadow" } },
      }),
    );
    const clock = new FakeClock();
    const seen: string[] = [];
    const asked: unknown[] = [];
    const answers: Readonly<Record<string, object>> = {
      "/repos/octo-org/widgets/installation": { id: 77 },
      "/app/installations/77/access_tokens": {
        token: "invented-installation-value",
        expires_at: new Date(clock.now().getTime() + 3_600_000).toISOString(),
      },
      "/repos/octo-org/widgets": { id: 5001, default_branch: "main" },
    };
    const fetch: FetchFn = (url, init) => {
      const { pathname } = new URL(url);
      const [scheme, credential = ""] = (init.headers["authorization"] ?? "").split(" ");
      const minted = credential === "invented-installation-value";
      seen.push(`${pathname} ${String(scheme)} ${minted ? "installation" : "signed"}`);
      if (pathname.endsWith("/access_tokens")) asked.push(JSON.parse(String(init.body)));
      const body = answers[pathname];
      return Promise.resolve({
        status: body === undefined ? 404 : 200,
        headers: {
          forEach: (callback) => {
            callback("application/json", "content-type");
          },
        },
        text: () => Promise.resolve(JSON.stringify(body ?? {})),
      });
    };
    const env = { APP_KEY: pem, HOOK: "invented-webhook-secret-value" };
    const files = new FakeConfigFiles({});
    const forges = await composeForges(config, {
      secrets: composeSecrets(config, { env, files, now: () => clock.now() }),
      ...{ fetch, clock, log: new MemoryLogger() },
    });
    const branch = await forges
      .get("main")
      .repo.defaultBranch({ forgeId: "main", slug: "octo-org/widgets" });
    assert.equal(branch, "main");
    assert.match(seen.at(-1) ?? "", /^\/repos\/octo-org\/widgets \S+ installation$/u);
    assert.ok(
      seen.some((line) => /access_tokens \S+ signed$/u.test(line)),
      seen.join("; "),
    );
    // Shadow mode hands it out, because it was minted for reading one repository only.
    const repo = { forgeId: "main", slug: "octo-org/widgets" };
    const cloning = await forges.get("main").identity.gitCredentials(repo);
    assert.equal(cloning?.access, "read");
    assert.equal(cloning.password, "invented-installation-value");
    const permissions = { metadata: "read", contents: "read" };
    assert.deepEqual(asked.at(-1), { repositories: ["widgets"], permissions });
  });
});
