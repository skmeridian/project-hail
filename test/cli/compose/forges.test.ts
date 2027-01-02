import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";

import { shownAccess, composeForges, requestBudgets } from "../../../src/cli/compose/forges.js";
import { composeSecrets } from "../../../src/cli/compose/secrets.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { ForgeConfig, HailConfig } from "../../../src/config/types.js";
import { SharedPauses } from "../../../src/forge/sharedPauses.js";
import type { FetchFn } from "../../../src/forge/transport.js";
import { RateLimited, isHostError } from "../../../src/forge/types.js";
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

describe("composed forges: one request budget for each account", () => {
  const answering = (
    status: number,
    headers: Readonly<Record<string, string>>,
    body: object,
  ): Awaited<ReturnType<FetchFn>> => ({
    status,
    headers: {
      forEach: (callback) => {
        for (const [name, value] of Object.entries(headers)) callback(value, name);
        callback("application/json", "content-type");
      },
    },
    text: () => Promise.resolve(JSON.stringify(body)),
  });

  const composed = (config: HailConfig, clock: FakeClock, fetch: FetchFn) =>
    composeForges(config, {
      secrets: composeSecrets(config, {
        ...{ env, files: new FakeConfigFiles({}) },
        now: () => clock.now(),
      }),
      ...{ fetch, clock, log: new MemoryLogger() },
    });

  it("keeps pacing.write_spacing between two writes", async () => {
    const clock = new FakeClock();
    const sentAt: number[] = [];
    const start = clock.now().getTime();
    const config = parseConfig(
      minimal({
        secrets: { one: "env:ONE", one_read: "env:ONE_READ", hook: "env:HOOK" },
        forges: { main: { ...forge("one"), pacing: { write_spacing: "7s" } } },
        repos: { "octo-org/widgets": { mode: "live" } },
      }),
    );
    const forges = await composed(config, clock, () => {
      sentAt.push(clock.now().getTime() - start);
      return Promise.resolve(answering(200, {}, []));
    });
    const target = { repo: { forgeId: "main", slug: "octo-org/widgets" }, number: 7 };
    const { labels } = forges.get("main");
    assert.ok(labels !== undefined);
    const add = () => labels.add({ kind: "pr", ...target }, ["hail:ready"]);
    const both = Promise.all([add(), add()]);
    for (let second = 0; second < 8; second += 1) {
      await new Promise(setImmediate);
      clock.advance(1000);
    }
    await both;
    assert.deepEqual(sentAt, [0, 7000]);
  });

  it("a refusal that one job saw keeps the next job from sending, on every forge of the account", async () => {
    const clock = new FakeClock();
    const reset = clock.now().getTime() + 600_000;
    let sent = 0;
    const spent = {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(reset / 1000),
      "x-ratelimit-resource": "core",
    };
    const fetch: FetchFn = () => {
      sent += 1;
      return Promise.resolve(
        sent === 1
          ? answering(403, spent, { message: "API rate limit exceeded" })
          : answering(200, {}, { id: 5001, default_branch: "main" }),
      );
    };
    const forges = await composed(CONFIG, clock, fetch);
    const ask = (forgeId: string, slug: string) =>
      forges.get(forgeId).repo.defaultBranch({ forgeId, slug });
    const later = (err: unknown) => err instanceof RateLimited && err.resetAt.getTime() === reset;

    await assert.rejects(ask("main", "octo-org/widgets"), later);
    await assert.rejects(ask("main", "octo-org/widgets"), later);
    // Another token of the same account, on the other forge id.
    await assert.rejects(ask("second", "octo-org/gadgets"), later);
    assert.equal(sent, 1);
    clock.advance(600_000);
    assert.equal(await ask("second", "octo-org/gadgets"), "main");
  });

  it("tells apart the installations of an app, the operator, and nothing else", () => {
    const clock = new FakeClock();
    const pauses = new SharedPauses({ clock, log: new MemoryLogger() });
    const budgets = (url: string, of: ForgeConfig) => requestBudgets(pauses, url, of);
    const app = { auth: { type: "app", app_id: 1, private_key: "${env:KEY}" }, bot_id: "4000" };
    const token = CONFIG.forges["main"];
    assert.ok(token !== undefined);
    const of = budgets("https://api.github.com", { ...token, ...app } as typeof token);
    const repo = (slug: string) => ({ method: "GET", repo: { forgeId: "main", slug } }) as const;
    const org = of(repo("octo-org/widgets"));
    assert.equal(of(repo("Octo-Org/gadgets")), org);
    assert.notEqual(of(repo("octo-lab/widgets")), org);
    assert.notEqual(of({ ...repo("octo-org/widgets"), identity: "operator" }), org);

    const bot = budgets("https://api.github.com/", token);
    assert.equal(bot(repo("octo-org/widgets")), bot(repo("octo-lab/widgets")));
    assert.equal(budgets("https://api.github.com", token)(repo("a/b")), bot(repo("a/b")));
    assert.notEqual(
      budgets("https://git.example.test/api/v3", token)(repo("a/b")),
      bot(repo("a/b")),
    );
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

describe("composed forges: an app that holds few permissions", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const repo = { forgeId: "main", slug: "octo-org/widgets" };
  const pr = { repo, number: 7 };
  const issue = "/repos/octo-org/widgets/issues/7";

  /** GitHub with an app that may not write `denied`. `sent` holds each call and whose token it carried. */
  async function appWithout(denied: string) {
    const main = {
      ...{ kind: "github", bot_id: "4000", webhook: { secret: "${env:HOOK}" } },
      auth: { type: "app", app_id: 4242, private_key: "${env:APP_KEY}" },
      operator_token: "${env:OPERATOR}",
    };
    const config = parseConfig(
      minimal({ forges: { main }, repos: { "octo-org/widgets": { mode: "live" } } }),
    );
    const clock = new FakeClock();
    const sent: string[] = [];
    const fetch: FetchFn = (url, init) => {
      const { pathname } = new URL(url);
      const at = clock.now().toISOString();
      const answer = (): [number, unknown] => {
        if (pathname.endsWith("/installation")) return [200, { id: 77 }];
        if (pathname.endsWith("/access_tokens")) {
          const { permissions } = JSON.parse(String(init.body)) as {
            permissions: Record<string, string>;
          };
          // As GitHub: one permission the app does not hold refuses the whole request.
          if (permissions[denied] === "write") return [422, { message: "not granted" }];
          const expires_at = new Date(clock.now().getTime() + 3_600_000).toISOString();
          return [201, { token: "invented-installation-value", expires_at }];
        }
        const credential = init.headers["authorization"]?.split(" ")[1];
        const by = credential === "invented-operator-value" ? "operator" : "app";
        sent.push(`${init.method} ${pathname} ${by}`);
        if (pathname.endsWith("/labels")) return [200, []];
        const user = { id: 4000, login: "hail[bot]", type: "Bot" };
        return [201, { id: 1, body: "Hello.", created_at: at, updated_at: at, user }];
      };
      const [status, body] = answer();
      const forEach = (callback: (value: string, name: string) => void): void => {
        callback("application/json", "content-type");
      };
      const text = () => Promise.resolve(JSON.stringify(body));
      return Promise.resolve({ status, headers: { forEach }, text });
    };
    const env = {
      ...{ APP_KEY: pem, HOOK: "invented-webhook-secret-value" },
      OPERATOR: "invented-operator-value",
    };
    const files = new FakeConfigFiles({});
    const forges = await composeForges(config, {
      secrets: composeSecrets(config, { env, files, now: () => clock.now() }),
      ...{ fetch, clock, log: new MemoryLogger() },
    });
    // Writes are a second apart, and this clock moves only when told to.
    return {
      host: forges.get("main"),
      sent,
      wait: () => {
        clock.advance(1000);
      },
    };
  }

  it("posts comments and labels without write access to contents, and cannot merge", async () => {
    const { host, sent, wait } = await appWithout("contents");
    assert.equal((await host.comments.post({ kind: "pr", ...pr }, "Hello.")).id, "1");
    wait();
    await host.labels?.add({ kind: "pr", ...pr }, ["bot"]);
    assert.deepEqual(sent, [`POST ${issue}/comments app`, `POST ${issue}/labels app`]);
    wait();
    await assert.rejects(
      host.prs.merge(pr, { method: "squash", expectedHead: "a".repeat(40) }),
      (error) => isHostError(error, "validation"),
    );
    assert.equal(sent.length, 2, "no merge is sent");
  });

  it("posts as the operator with the token of the operator", async () => {
    const { host, sent } = await appWithout("issues");
    await host.comments.post({ kind: "pr", ...pr }, "Hello.", { as: "operator" });
    assert.deepEqual(sent, [`POST ${issue}/comments operator`]);
  });

  it("names the permissions it needs when it may not post", async () => {
    const { host, sent } = await appWithout("issues");
    await assert.rejects(
      host.comments.post({ kind: "pr", ...pr }, "Hello."),
      (error) =>
        isHostError(error, "forbidden") &&
        /Issues: write and Pull requests: write/u.test(error.message),
    );
    assert.deepEqual(sent, []);
  });
});

describe("composed forges: whether an app may push to a protected branch", () => {
  const WIDGETS = "/repos/octo-org/widgets";
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  /** GitHub with classic protection. It lets a token push that may write contents, if `lets` is true. */
  async function ask(granted: "read" | "write", lets: boolean) {
    const main = {
      ...{ kind: "github", bot_id: "4000", webhook: { secret: "${env:HOOK}" } },
      auth: { type: "app", app_id: 4242, private_key: "${env:APP_KEY}" },
    };
    const config = parseConfig(
      minimal({ forges: { main }, repos: { "octo-org/widgets": { mode: "shadow" } } }),
    );
    const clock = new FakeClock();
    const created: unknown[] = [];
    const rule = (viewerCanPush: boolean) => ({
      ...{ requiredApprovingReviewCount: 0, requiresCodeOwnerReviews: false },
      ...{ requiresLinearHistory: false, requiresSignatures: false, viewerCanPush },
      requiresConversationResolution: false,
    });
    const fetch: FetchFn = (url, init) => {
      const { pathname } = new URL(url);
      const mayWrite = init.headers["authorization"]?.endsWith("invented-write") === true;
      const answer = (): unknown => {
        switch (pathname) {
          case `${WIDGETS}/installation`:
            return { id: 77, permissions: { contents: granted } };
          case "/app/installations/77/access_tokens": {
            const { permissions } = JSON.parse(String(init.body)) as {
              permissions: { contents: string };
            };
            created.push(permissions.contents);
            const expires_at = new Date(clock.now().getTime() + 3_600_000).toISOString();
            return { token: `invented-${permissions.contents}`, expires_at };
          }
          case `${WIDGETS}/branches/main`:
            return { protected: true, protection: { enabled: true } };
          case `${WIDGETS}/rules/branches/main`:
            return [];
          case "/graphql":
            return { data: { repository: { ref: { refUpdateRule: rule(mayWrite && lets) } } } };
          default:
            // As GitHub answers an app: every value is false, although it may read.
            return { permissions: { admin: false, push: false, pull: false } };
        }
      };
      const type = (callback: (value: string, name: string) => void) => {
        callback("application/json", "content-type");
      };
      return Promise.resolve({
        status: 200,
        headers: { forEach: type },
        text: () => Promise.resolve(JSON.stringify(answer())),
      });
    };
    const env = { APP_KEY: pem, HOOK: "invented-webhook-secret-value" };
    const files = new FakeConfigFiles({});
    const secrets = composeSecrets(config, { env, files, now: () => clock.now() });
    const forges = await composeForges(config, { secrets, fetch, clock, log: new MemoryLogger() });
    const { checks } = forges.get("main");
    const found = await checks.requiredFor?.({ forgeId: "main", slug: "octo-org/widgets" }, "main");
    const rules = found?.leftToHost?.flatMap((source) => source.rules);
    return { rules, pushUnknown: found?.pushUnknown, created };
  }

  it("asks with the credential that merges, and creates none for an app that may only read", async () => {
    assert.deepEqual(await ask("read", true), {
      ...{ rules: [], pushUnknown: true, created: ["read"] },
    });
    assert.deepEqual(await ask("write", true), {
      ...{ rules: [], pushUnknown: undefined, created: ["read", "write"] },
    });
    assert.deepEqual(await ask("write", false), {
      ...{ rules: ["restricted pushes"], pushUnknown: undefined, created: ["read", "write"] },
    });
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

describe("what the permissions of a GitHub App show", () => {
  const READ = {
    metadata: "read",
    contents: "read",
    pull_requests: "read",
    issues: "read",
    checks: "read",
    statuses: "read",
    actions: "read",
  };
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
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
    }),
  );
  const shown = async (permissions: unknown) => {
    const asked: string[] = [];
    const clock = new FakeClock();
    const access = await shownAccess(
      "main",
      config,
      { forgeId: "main", slug: "octo-org/widgets" },
      {
        secrets: composeSecrets(config, {
          env: {
            HOOK: env.HOOK,
            APP_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          },
          files: new FakeConfigFiles({}),
          now: () => clock.now(),
        }),
        fetch: (url, init) => {
          asked.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
          return Promise.resolve({
            status: 200,
            headers: { forEach: (callback) => void callback("application/json", "content-type") },
            text: () => Promise.resolve(JSON.stringify({ id: 9, permissions })),
          });
        },
        clock,
        log: new MemoryLogger(),
      },
    );
    assert.deepEqual(asked, ["GET /repos/octo-org/widgets/installation"]);
    return access;
  };
  const uses = { read: true, post: false, "git-push": false, write: false, checks: false };

  it("shows read for an App that can only read", async () => {
    assert.deepEqual(await shown(READ), { signedIn: "yes", appUses: uses });
  });

  it("shows read, posting and pushing for an App that may write", async () => {
    const granted = { ...READ, contents: "write", issues: "write", pull_requests: "write" };
    assert.deepEqual(await shown(granted), {
      signedIn: "yes",
      appUses: { ...uses, post: true, "git-push": true, write: true },
    });
  });

  it("does not show read when one of its permissions is missing", async () => {
    const granted = Object.fromEntries(Object.entries(READ).filter(([name]) => name !== "actions"));
    assert.deepEqual(await shown(granted), { signedIn: "yes", appUses: { ...uses, read: false } });
  });

  it("shows nothing when the host does not name the permissions", async () => {
    assert.deepEqual(await shown(undefined), { signedIn: "yes", appUses: null });
  });
});
